import { forwardRef, lazy, Suspense, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { Update } from "@tauri-apps/plugin-updater";
import {
  Activity, AlertTriangle, ArrowDownToLine, Blend, Brush, Circle, Bookmark, Check, ChevronDown, Clipboard, Clock, Columns2, Contrast, Copy, CornerDownRight, Cpu, Crop, Crosshair,
  Download, Ellipsis, Eraser, Eye, FileImage, FilePlus2, FileText, Film, FlipHorizontal2, FlipVertical2, Focus, Folder, FolderOpen,
  Gamepad2, GitCompareArrows, Grid2X2, Grid3X3, Grip, Hand, Image, Keyboard, Lasso, Layers, Maximize2, Merge, Moon, Move, Music,
  PaintBucket, Palette, PanelLeftOpen, PanelRight, Pencil, PictureInPicture2, Pin, Pipette, Play, Plus, SkipForward, Redo2, RefreshCw, Repeat2, RotateCcw, RotateCw,
  Ruler, Save, Scan, Scissors, Search, Settings as SettingsIcon, Slash, SlidersHorizontal, Sparkles, Square, Stamp, Sun, Tag, Trash2, Type, Undo2,
  Wand2, WandSparkles, X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { agentHandoff, DrawingActions, DrawingBadge, useAgentDrawings } from "./components/AgentDrawing";
import { canSaveAgentProject, resolveAgentTarget, validateStream } from "./core/agentDrawing";
import type { StreamDrawing, StreamSave } from "./core/agentDrawing";
import { Drawing, usePbrPixels } from "./Drawing";
import type { FloatingEdit, PaintTarget, StrokeDraft, ViewActions } from "./Drawing";
import { changeToolBrush, initialBrush, readBrushLibrary } from "./core/drawing/brushPresets";
import type { BrushSettings } from "./core/drawing/brushPresets";
import { applyLayerAction, layerOrder, pickLayers } from "./core/layers/multi";
import type { LayerAction, LayerSelection } from "./core/layers/multi";
import { defaultMove, hitLayers, movableLayers, movePixels } from "./core/layers/move";
import type { MoveOptions } from "./core/layers/move";
import { Inspector, ToolControls, ToolRail } from "./Panels";
import { layoutMenu, useWorkspaceLayout } from "./components/WorkspaceLayout";
import type { InspectorTab } from "./Panels";
import type { OneOffExport, SelectionOperation } from "./Dialogs";
import { applyRasterFilter } from "./core/fx/rasterJob";
import { runRasterJob } from "./core/fx/rasterRunner";
import type { FilterKind, OperationKind, OperationValues, RasterJob } from "./core/fx/rasterJob";
import { Dialog, IconButton, label, Popup, scrollToolbar, templateOptions } from "./ui";
import type { MenuItem, MenuState, OpenMenu, TemplateKind } from "./ui";
import { TitleBar } from "./components/TitleBar";
import { PanelBoundary } from "./components/PanelBoundary";
import { readSession, restoreView, SESSION_KEY, sessionTab, sessionTabs } from "./core/session";
import type { SessionTab } from "./core/session";
import { pointCopy, recoveryItems, sessionWithPending } from "./core/restorePoints";
import { StartupSplash } from "./components/StartupSplash";
import type { UiCommandPaletteItem } from "./components/CommandPalette";
import { navigationItems } from "./core/navigation";
import type { Destination, PaletteMode } from "./core/navigation";
import { SegmentedControl } from "./components/ui/Controls";
import { PixelTooltipHost } from "./components/ui/PixelTooltip";
import { computeReorderShift, computeReorderSlot } from "./core/uiControlMath";
import type { DragItemMetric } from "./core/uiControlMath";
import { detectDesktopPlatform, formatWindowTitle } from "./core/windowState";
import { Artwork, decodeLocalImage, FrameThumbnail, frameThumbnailSource } from "./Artwork";
import type { ArtworkPatch } from "./Artwork";
import { allTools, familyModes, installShortcuts, isSelectionTool, mergeShortcuts, resolveTool, shortcutCommands, shortcutLabel, toolFamily, toolName, toolSearchKeywords } from "./shortcuts";
import type { ShortcutActions, ShortcutId, Tool } from "./shortcuts";
import type { PbrLightingView, TileLightView } from "./components/TileLightPanel";
import type { AnnotationMode } from "./components/MetadataOverlay";
import { actionGroups, macroKey, MACRO_FILE_SUFFIX, previewAction, readMacroLibrary, writesFiles } from "./core/macros";
import type { MacroLibrary } from "./core/macros";
import type { MotionPreview, MotionTracking } from "./components/MotionPanel";
import type { TilemapPaletteView } from "./components/TilemapPalette";
import * as bridge from "./core/bridge";
import type { InstallInfo, RecoverySnapshot, SampleKind } from "./core/bridge";
import { adjacentTab, canBatchSave, cleanNeighbors, createWorkspace, openTab, closeTab, switchTab, reorderTab, uniqueDocumentName, markDirty, markSaved, isTabDirty, setTabSnapshot, setTabView } from "./core/workspace";
import type { DocTab, SplitView, WorkspaceState } from "./core/workspace";
import { applyCommand, captureCelPatch } from "./core/history";
import type { DocPatch, DocPatchCommand, HistorySnapshotSlot } from "./core/history";
import { createFrameCache, createFramePool } from "./core/frameCache";
import { compositeFrame, prepareStrokeComposite } from "./core/compositor";
import type { StrokeComposite, StrokeCompositor } from "./core/compositor";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, materialMapsFromNormalMap, MAX_CUSTOM_BRUSHES, MAX_SIDE, MAX_UNIQUE_CEL_PIXELS, PROJECT_EXTENSION, PROJECT_FORMAT, PROJECT_VERSION, referencedCelIds } from "./core/types";
import type { ExportProfile, GameMetadata, LayerId, MaterialChannel, PixelDocument, Pixels, Point, ProjectManifest, Rect, SelectionMask } from "./core/types";
import { addLayer, addGroup, mergeDown, mergeVisible, flattenAll, updateLayer, updateReferenceLayer, addReferenceLayer,
  isLayerEffectivelyLocked, isLayerEffectivelyVisible, toggleClippingMask, toggleSolo } from "./core/layers";
import type { LayerSolo } from "./core/layers";
import { newRasterLayer } from "./core/layers/edit";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { formatColor, packRgba, parseColor, unpackRgba } from "./core/palette/color";
import type { RgbaImage } from "./core/palette/color";
import { appendUniqueColors, countPaletteColorPixels, liveRecolor, recolorPixelsPreview, setPaletteColor } from "./core/palette/ops";
import { pushRecentColor, readColorPreferences, toggleFavorite } from "./core/palette/recent";
import { upsertPaletteVariant } from "./core/palette/swap";
import { DEFAULT_ONION_SETTINGS } from "./core/timeline/onion";
import type { OnionSettings } from "./core/timeline/onion";
import { computeFrameDiff } from "./core/timeline/frameDiff";
import type { PreviewLoop } from "./core/timeline/playback";
import { createPlaybackPlan, nextPlaybackFrames, resolvePreviewLoop, startPlayback } from "./core/timeline/playback";
import { alignFramesToGround, insertFrame } from "./core/timeline/ops";
import { setSlice9, transformMetadata } from "./core/metadata";
import type { MetadataTransform } from "./core/metadata";
import { changedBounds } from "./core/drawing/pixels";
import { intersectRects } from "./core/drawing/geometry";
import type { SymmetryOptions } from "./core/drawing/symmetry";
import { combineSelections, invertSelection, rectangleSelection } from "./core/selection/mask";
import { borderSelection, contractSelection, expandSelection, strokeSelection } from "./core/selection/modify";
import { wandSelection } from "./core/selection/wand";
import { commitFloating, createFloatingSelection, extractFloating, flipFloating, previewFloating, rotateFloatingQuarter, scaleFloating, translateFloating } from "./core/selection/transform";
import { alignmentDelta, defaultSelectionOptions, moveOutline, resizeBounds } from "./core/selection/workflow";
import type { TransformAction } from "./core/selection/workflow";
import { autoTrim, cropToSelection, flipCanvas, rotateCanvas, scaleCanvas2x, scaleCanvasNearest } from "./core/fx/canvasOps";
import type { CanvasCrop } from "./core/fx/canvasOps";
import { findIsolatedPixels } from "./core/fx/cleanup";
import { createCenterGuides, defaultGuidesState } from "./core/guides";
import type { GuidesState } from "./core/guides";
import { batchTransformCels } from "./core/selection/batchTransform";
import { createAutoTileTemplate } from "./core/tiles/autotile";
import { addTile, addTilemapLayer, addTilesetAsset, createTilesetAsset } from "./core/tiles/tilesetOps";
import { transformTileStamp } from "./core/tiles/tilemap";
import type { TileTransform } from "./core/tiles/tilemap";
import { getMotionPath, moveMotionNode } from "./core/motion/motionPath";
import { getFrameStartTimes } from "./core/motion/audioSync";
import { getPbrBrushColor, materialChannelEnabled, readMaterialFrame, writeMaterialCel } from "./core/pbr/materialOps";
import { captureCustomBrush } from "./core/drawing/customBrush";
import type { CapturedCustomBrush } from "./core/drawing/customBrush";
import { addRecentFile, changeRecentFile, defaultSettings, normalizeRecentFiles, resolveControlBarPosition, resolveRightClickAction, resolveThemeMode } from "./core/settings";
import type { RecentFile, RightClickAction, Settings } from "./core/settings";
import type { AgentReview } from "./core/agentCompare";
import { lintDocument } from "./core/lint";
import { resolveElementCenter, runThemeTransition } from "./core/themeTransition";
import type { ThemeOrigin } from "./core/themeTransition";
import { setLocale, t } from "./core/i18n";
import { checkForUpdate, downloadUpdate, friendlyUpdateError, INITIAL_DOWNLOAD_PROGRESS, installUpdateAndRestart, shouldShowUpdateToast } from "./core/updater";
import type { UpdateDialogState } from "./core/updater";
import { basename, chooseSave, readPixels, stem, tabTitle, writePixels } from "./native";
import { parentDirectory, pathKey } from "./core/projectAssets";

const LazyHistory = lazy(() => import("./components/HistoryPanel").then(({ HistoryPanel }) => ({ default: HistoryPanel })));
const LazyCommandPalette = lazy(() => import("./components/CommandPalette"));
const LazySplitViewport = lazy(() => import("./components/SplitViewport").then(({ SplitViewport }) => ({ default: SplitViewport })));
const LazyProjectHub = lazy(() => import("./components/ProjectHubDrawer"));
const ProjectHome = lazy(() => import("./components/ProjectHome"));
const LazyShortcutEditor = lazy(() => import("./components/ShortcutEditor"));
const LazyUpdateDialog = lazy(() => import("./components/UpdateDialog"));
const LazyLicenseDialog = lazy(() => import("./components/LicenseDialog"));
const LazyUpdateToast = lazy(() => import("./components/UpdateToast"));
const SaveManager = lazy(() => import("./components/SaveManager"));
const LazyMacro = lazy(() => import("./components/MacroDialog"));
const LazyMotion = lazy(() => import("./components/MotionPanel"));
const LazyTiles = lazy(() => import("./components/TileLightPanel").then((module) => ({ default: module.TileWorkshopPanel })));
const LazyPbr = lazy(() => import("./components/TileLightPanel").then((module) => ({ default: module.PbrLightingPanel })));
const LazyReferenceBoard = lazy(() => import("./components/ReferenceBoard").then(({ ReferenceBoard }) => ({ default: ReferenceBoard })));
const LazyOnboardingTour = lazy(() => import("./components/OnboardingTour").then(({ OnboardingTour }) => ({ default: OnboardingTour })));
const LazyAgentConnect = lazy(() => import("./components/AgentConnectDialog"));
const LazyBmfont = lazy(() => import("./components/BmfontDialog"));
const LazyStylePipeline = lazy(() => import("./components/StylePipelineDialog"));
const LazyVisualDiff = lazy(() => import("./components/VisualDiffOverlay"));
const LazyAgentCompare = lazy(() => import("./components/VisualDiffOverlay").then(module => ({ default: module.AgentCompare })));
const LazyArtCheck = lazy(() => import("./components/ArtCheckDialog"));
const LazyTimeline = lazy(() => import("./components/Timeline").then(({ Timeline }) => ({ default: Timeline })));
const loadDialogs = () => import("./Dialogs");
const BatchDialog = lazy(() => loadDialogs().then(({ BatchDialog }) => ({ default: BatchDialog })));
const BrushDialog = lazy(() => loadDialogs().then(({ BrushDialog }) => ({ default: BrushDialog })));
const ColorDialog = lazy(() => loadDialogs().then(({ ColorDialog }) => ({ default: ColorDialog })));
const ConfirmDialog = lazy(() => loadDialogs().then(({ ConfirmDialog }) => ({ default: ConfirmDialog })));
const DitherDialog = lazy(() => loadDialogs().then(({ DitherDialog }) => ({ default: DitherDialog })));
const ExportDialog = lazy(() => loadDialogs().then(({ ExportDialog }) => ({ default: ExportDialog })));
const KeysDialog = lazy(() => loadDialogs().then(({ KeysDialog }) => ({ default: KeysDialog })));
const LiveFxDialog = lazy(() => loadDialogs().then(({ LiveFxDialog }) => ({ default: LiveFxDialog })));
const OperationDialog = lazy(() => loadDialogs().then(({ OperationDialog }) => ({ default: OperationDialog })));
const PixelateDialog = lazy(() => loadDialogs().then(({ PixelateDialog }) => ({ default: PixelateDialog })));
const PixelTextDialog = lazy(() => loadDialogs().then(({ PixelTextDialog }) => ({ default: PixelTextDialog })));
const RecoveryDialog = lazy(() => import("./components/RecoveryDialog"));
const SpriteLibrary = lazy(() => import("./components/SpriteLibrary"));
const RestorePoints = lazy(() => import("./components/RestorePoints"));
const SelectionDialog = lazy(() => loadDialogs().then(({ SelectionDialog }) => ({ default: SelectionDialog })));
const SheetSliceDialog = lazy(() => loadDialogs().then(({ SheetSliceDialog }) => ({ default: SheetSliceDialog })));
const SizeDialog = lazy(() => loadDialogs().then(({ SizeDialog }) => ({ default: SizeDialog })));
const TextDialog = lazy(() => loadDialogs().then(({ TextDialog }) => ({ default: TextDialog })));

type Answer = "save" | "discard" | "cancel";
type Modal = { kind: "new" | "resize" | "keys" | "dither" | "ramp" | "settings" | "update" | "license" | "motion" | "batch" | "pixelate" | "pixelText" | "brushes" | "agentConnect" | "bmfont" | "stylePipeline" | "artCheck" | "agentCompare" }
  | { kind: "sprites"; capture: boolean }
  | { kind: "saves"; focusId?: string }
  | { kind: "export"; slotItems?: boolean }
  | { kind: "liveFx"; layerId: LayerId }
  | { kind: "pixelTextAt"; point: Point }
  | { kind: "modifySelection"; operation: SelectionOperation }
  | { kind: "motionPreview"; preview: MotionPreview }
  | { kind: "color"; target: "fg" | "bg" | number }
  | { kind: "operation"; operation: OperationKind }
  | { kind: "variant"; id?: string }
  | { kind: "confirm"; name: string; resolve: (answer: Answer) => void }
  | { kind: "recovery" | "restorePoints" };

type EditorView = {
  renamingLayer?: LayerId | null;
  locatedLayer?: { id: LayerId };
  layerSelection?: LayerSelection;
  inspector: InspectorTab; tile: TileLightView; symmetry: SymmetryOptions; guides: GuidesState; grid: boolean; dark: boolean | null;
  frameDiff: boolean;
  pbr: PbrLightingView | null; tiles: TilemapPaletteView; motion: MotionTracking;
  variant: string | null; liveRecolor: boolean; solo: LayerSolo | null;
  annotation: AnnotationMode; annotationName: string; hold: boolean; annotationsVisible: boolean;
  previewLoop?: PreviewLoop; previewRate?: number; timelineZoom?: number;
  hidden: ReadonlySet<string>; annotationId: string | null; timelineTag: string | null; onionEnabled: boolean; onion: OnionSettings;
};
type SyncResult = { profileId: string; profileName: string; success: boolean; elapsedMs: number; files: string[]; error: string | null };
type SyncState = { running: boolean; revisions: Record<string, number>; error?: string };
type SyncOptions = { options?: OneOffExport };
type CloseState = { closing: string | null; quitting: boolean };
type ClipboardSource = { image: FloatingEdit['image']; selected: SelectionMask };
type HubState = { root: string | null; assets: bridge.WorkspaceAsset[]; query: string;
  activity: "idle" | "scanning" | "syncing"; message?: string; error?: string };

const brushKey = "pixelpen.brushes.v1";
const colorKey = "pixelpen.colors.v1";
const hints: Partial<Record<Tool, readonly [string, string]>> = {
  pencil: ["左键绘制 · 右键背景色 · Alt 取色", "Left draw · Right background · Alt pick"],
  fill: ["按住预览 · 横拖调容差 · 松开填色 · Esc 取消", "Hold to preview · Drag sideways for tolerance · Release to fill · Esc cancels"],
  wand: ["横拖调容差 · Shift 加选 · Alt 减选 · Esc 取消", "Drag sideways for tolerance · Shift adds · Alt subtracts · Esc cancels"],
  lasso: ["Shift 添加 · Alt 减去 · Shift+Alt 交集", "Shift add · Alt subtract · Shift+Alt intersect"],
  picker: ["拖动预览，松开取色 · 左键前景 · 右键背景 · Esc 取消", "Drag to preview · Left for foreground · Right for background · Esc to cancel"],
  shade: ["左键提亮 · 右键压暗", "Left lighten · Right darken"],
  metadata: ["拖动标注 · 引擎检查器可精确编辑", "Drag annotations · Edit precisely in Engine inspector"],
  move: ["拖动移动图层 · Shift 锁轴 · 右键选层 · 方向键微调", "Drag to move · Shift locks axis · Right-click to pick · Arrows nudge"],
  hand: ["拖动平移 · 0 适应窗口", "Drag to pan · 0 to fit view"],
};
const runtime = isTauri();
const OPEN_EXTENSIONS = [PROJECT_EXTENSION, "png", "ase", "aseprite", "gif"];

const icon = document.createElement("link");
icon.rel = "icon";
icon.href = "/pixelpen.png";
if (!document.head.querySelector('link[rel="icon"]')) document.head.append(icon);
const blankPixels = (w: number, h: number): Pixels => new Uint8ClampedArray(w * h * 4);
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
const fullCanvas = (doc: PixelDocument): Rect => ({ x: 0, y: 0, w: doc.width, h: doc.height });
const errorMessage = (error: unknown) => {
  if (error === bridge.FILE_CHANGED) return label("磁盘版本已变化，请核对后再保存。", "The file changed on disk. Review it before saving.");
  if (error === bridge.FILE_MISSING) return label("找不到工程文件，可能已移动或删除。", "The project file was moved or deleted.");
  return error instanceof Error ? error.message : String(error);
};
const normalizedColor = (value: string) => formatColor(parseColor(value));
function freshDocument(name: string, width: number, height: number, fps = 8): PixelDocument {
  const normalMap = { enabled: false, cels: {} };
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, name, width, height, fps, activeFrame: 0, activeLayer: 0,
    layers: [newRasterLayer("lyr_0", label("图层 1", "Layer 1"))],
    frames: [{ id: "frm_0", cels: {}, durationMs: Math.max(1, Math.round(1000 / fps)), events: [] }],
    celStore: new Map(), tilemapStore: new Map(), tilePixelStore: new Map(),
    palette: [...PALETTE_PRESETS[0].colors], paletteVariants: [], tags: [], tilesets: [],
    metadata: defaultMetadata(), tileConfig: defaultTileConfig(), normalMap,
    materialMaps: materialMapsFromNormalMap(normalMap), exportProfiles: [] };
}

function initialView(doc: PixelDocument): EditorView {
  const activeMap = doc.layers[doc.activeLayer];
  const tileset = doc.tilesets?.find(({ id }) => id === activeMap?.tilesetId);
  const tile = tileset?.tiles[0];
  const stamp = tile ? { width: 1, height: 1, cells: Uint32Array.of(tile.index) } : null;
  return { inspector: "paint", tile: { wrapOpacity: 0.4, showGuide: true,
    gridPlacement: { offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0 },
    normalEditing: false, normalColor: "#8080FF", generation: { bevelWidth: 3, strength: 1, profile: "smooth" },
    invertY: false, previewLighting: false, light: { lx: doc.width / 2, ly: doc.height / 2,
      lz: Math.max(8, Math.round(Math.max(doc.width, doc.height) / 2)), ambient: 0.25, specular: 0.22, color: [255, 255, 255] } },
    pbr: null, tiles: { tilesetId: tileset?.id ?? null, stamp, mode: "stamp" }, motion: { target: null, radius: 6 },
    symmetry: { mode: "none" }, guides: defaultGuidesState(), grid: false, dark: null, frameDiff: false,
    variant: null, liveRecolor: false, solo: null, annotation: "pivot", annotationName: "", hold: false, annotationsVisible: false,
    hidden: new Set(), annotationId: null, timelineTag: null, onionEnabled: false, onion: { ...DEFAULT_ONION_SETTINGS } };
}

function currentDoc(tab: DocTab): PixelDocument {
  const { doc, activeFrame, activeLayer } = tab;
  return doc.activeFrame === activeFrame && doc.activeLayer === activeLayer ? doc : { ...doc, activeFrame, activeLayer };
}

type FrameStroke = {
  doc: PixelDocument;
  frame: number;
  layerId: LayerId;
  variant: string | null;
  refs: ReadonlyMap<string, RgbaImage> | undefined;
  diffuse: StrokeCompositor;
  visual?: StrokeCompositor;
  patch?: ArtworkPatch;
};

type StrokePreview = {
  cache: FrameStroke;
  target: PaintTarget;
  diffuse: StrokeComposite;
  visual?: StrokeComposite;
};

type ShowCursor = (point: Point | null, sample?: string) => void;

const CursorStatus = forwardRef<ShowCursor, { width: number; pixels: Pixels }>(
  function CursorStatus({ width, pixels }, ref) {
    const [point, setPoint] = useState<(Point & { sample?: string }) | null>(null);
    useImperativeHandle(ref, () => (next, sample) => {
      setPoint((last) => last?.x === next?.x && last?.y === next?.y && last?.sample === sample ? last
        : next && sample ? { ...next, sample } : next);
    }, []);
    return <><span className="coordinates mono">{point ? "X " + point.x + "  Y " + point.y : "X —  Y —"}</span>
      {point && <span className="mono status-rgba">{point.sample ?? pixelLabel(pixels, width, point)}</span>}</>;
  });

function documentDiff(before: PixelDocument, after: PixelDocument): DocPatchCommand | null {
  const diff: DocPatchCommand = { kind: "docPatch", before: {}, after: {} };
  function include<K extends keyof DocPatch & keyof ProjectManifest>(key: K) {
    if (before[key] !== after[key]) { diff.before[key] = before[key]; diff.after[key] = after[key]; }
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)] as (keyof PixelDocument)[])) {
    if (key !== "celStore" && key !== "tilemapStore" && key !== "tilePixelStore" && key !== "format" && key !== "version") include(key);
  }
  function storeChanges<T>(previous: ReadonlyMap<string, T> | undefined, next: ReadonlyMap<string, T> | undefined) {
    if (previous === next) return null;
    const removed = new Map<string, T | undefined>(), added = new Map<string, T | undefined>();
    for (const id of new Set([...(previous?.keys() ?? []), ...(next?.keys() ?? [])])) {
      const from = previous?.get(id), to = next?.get(id);
      if (from !== to) { removed.set(id, from); added.set(id, to); }
    }
    return removed.size ? [removed, added] as const : null;
  }
  const cels = storeChanges(before.celStore, after.celStore);
  if (cels) [diff.before.celStore, diff.after.celStore] = cels;
  const maps = storeChanges(before.tilemapStore, after.tilemapStore);
  if (maps) [diff.before.tilemapStore, diff.after.tilemapStore] = maps;
  const tiles = storeChanges(before.tilePixelStore, after.tilePixelStore);
  if (tiles) [diff.before.tilePixelStore, diff.after.tilePixelStore] = tiles;
  return Object.keys(diff.after).length ? diff : null;
}

function checkCanvasBudget(w: number, h: number, cels: number) {
  if (w < 1 || h < 1 || w > MAX_SIDE || h > MAX_SIDE || w * h * cels > MAX_UNIQUE_CEL_PIXELS) {
    throw new Error(label("画布尺寸或关联 Cel 像素总量超过工程上限。", "Canvas dimensions or linked Cel pixels exceed project limits."));
  }
}

function pixelsForFrame(doc: PixelDocument, frameId: string, layerId: string | null, channel: MaterialChannel = "normal") {
  const frame = doc.frames.find(({ id }) => id === frameId);
  if (!frame) return {};
  const id = layerId === null ? getMaterialMaps(doc).cels[channel][frameId] : frame.cels[layerId];
  return { id, buffer: id ? doc.celStore.get(id) : undefined };
}

function rasterScope(doc: PixelDocument, scope: string) {
  const layers = doc.layers.filter(({ id, kind }, index) => kind === "raster" && !isLayerEffectivelyLocked(doc.layers, index)
    && (scope === "doc" || id === doc.layers[doc.activeLayer].id));
  const frames = scope === "cel" ? [doc.frames[doc.activeFrame]] : doc.frames;
  const ids = new Set<string>();
  for (const frame of frames) for (const layer of layers) {
    const id = frame.cels[layer.id];
    if (id) ids.add(id);
  }
  return ids;
}

function reframePixels(pixels: Pixels, oldW: number, oldH: number, w: number, h: number, offset: Point) {
  const region = intersectRects({ x: offset.x, y: offset.y, w: oldW, h: oldH }, { x: 0, y: 0, w, h });
  const result = blankPixels(w, h);
  if (region.w <= 0) return result;
  for (let row = region.y; row < region.y + region.h; row++) {
    const start = ((row - offset.y) * oldW + region.x - offset.x) * 4;
    result.set(pixels.subarray(start, start + region.w * 4), (row * w + region.x) * 4);
  }
  return result;
}

function canvasDocument(doc: PixelDocument, width: number, height: number, op: MetadataTransform, buffers: Iterable<[string, Pixels]>): PixelDocument {
  if (doc.layers.some(({ kind }) => kind === "tilemap")) {
    throw new Error(label("画布变换需要先将瓦片地图转换为栅格。", "Rasterize the tilemap before transforming the canvas."));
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
  for (const brush of doc.customBrushes ?? []) {
    const pixels = doc.celStore.get(brush.celId);
    if (pixels) celStore.set(brush.celId, pixels);
  }
  return { ...doc, width, height, layers, tileConfig, celStore, metadata: transformMetadata(doc.metadata, op) };
}

function cropDocument(doc: PixelDocument, ids: string[], result: CanvasCrop) {
  if (result.width === doc.width && result.height === doc.height) return doc;
  return canvasDocument(doc, result.width, result.height, {
    kind: "crop", width: doc.width, height: doc.height, rect: { x: -result.dx, y: -result.dy, w: result.width, h: result.height },
  }, ids.map((id, index) => [id, result.cels[index]]));
}

function syncDescription(results: SyncResult[]) {
  if (!results.length) return label("没有待同步的预设", "No profiles to sync");
  const errors = results.filter(({ success }) => !success);
  const total = results.reduce((elapsed, result) => elapsed + result.elapsedMs, 0);
  if (errors.length) {
    const names = errors.map(({ profileName, error }) => profileName + " · " + (error ?? label("同步失败", "Sync failed"))).join(" / ");
    return (results.length - errors.length) + "/" + results.length + label(" 个预设完成 · ", " profiles synced · ") + names;
  }
  const names = results.map(({ profileName }) => profileName).join(label("、", ", "));
  const files = results.flatMap((result) => result.files).map((path) => basename(path));
  const outputs = files.length <= 3 ? files.join(" + ") : files.length + label(" 个文件", " files");
  return names + " · " + outputs + " · " + total + " ms";
}

async function exportOne(doc: PixelDocument, path: string | null, profile: ExportProfile, { options }: SyncOptions = {}) {
  const headers = options ? { "x-pixelpen-export-options": btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(options)))) } : undefined;
  return invoke<SyncResult>("run_export_profile", bridge.encodeProjectPacket({ ...doc, exportProfiles: [profile] }, path ?? undefined), headers ? { headers } : undefined);
}

async function imageReference(path: string): Promise<RgbaImage> {
  if (path.startsWith("data:image/png;base64,")) {
    const encoded = path.slice("data:image/png;base64,".length);
    const data = Uint8Array.from(atob(encoded), (byte) => byte.charCodeAt(0));
    return decodeLocalImage(new Blob([data], { type: "image/png" }));
  }
  if (!runtime || !/\.png$/i.test(path)) throw new Error(label("无法读取参考图，请重新导入。", "Could not read reference image. Please re-import it."));
  const doc = await bridge.openProject(path);
  return { width: doc.width, height: doc.height, pixels: compositeFrame(doc, 0, { forExport: true }) };
}

export function App() {
  const [state, setState] = useState(createWorkspace);
  const workspace = useRef(state);
  const [settings, setSettings] = useState(defaultSettings);
  const [systemPrefersLight, setSystemPrefersLight] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: light)").matches
      : false,
  );
  const systemPrefersLightRef = useRef(systemPrefersLight);
  systemPrefersLightRef.current = systemPrefersLight;
  const resolvedTheme = resolveThemeMode(settings.themeMode, systemPrefersLight);
  const settingsRef = useRef(settings);
  const settingsReady = useRef<Promise<void>>(Promise.resolve());
  const settingsWrites = useRef<Promise<void>>(Promise.resolve());
  const [installInfo, setInstallInfo] = useState<InstallInfo | null>(null);
  const installInfoRef = useRef<InstallInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateDialogState>({ kind: "idle" });
  const [showConflicts, setShowConflicts] = useState(true);
  const conflicts = state.tabs.filter((item) => item.diskConflict);
  const agentReviews = useRef(new Map<string, AgentReview>());
  const diffBaselineRef = useRef<Map<string, { width: number; height: number; pixels: Pixels; label: string; frameId?: string }>>(new Map());
  const [visualDiff, setVisualDiff] = useState<{ beforeLabel: string; beforePixels: Pixels; width: number; height: number } | null>(null);
  const updateStateRef = useRef<UpdateDialogState>(updateState);
  updateStateRef.current = updateState;
  const pendingUpdateRef = useRef<Update | null>(null);
  const updateCheckBusyRef = useRef(false);
  const startupUpdateTimerRef = useRef<number | null>(null);
  const startupUpdateScheduledRef = useRef(false);
  const bindings = useMemo(() => mergeShortcuts(settings.customKeymap), [settings.customKeymap]);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const shortcut = (id: ShortcutId) => shortcutLabel(bindings, id);
  const shortcutTitle = (text: string, id: ShortcutId) => [text, shortcut(id)].filter(Boolean).join(" · ");
  const [views, setViews] = useState<Record<string, EditorView>>(() =>
    Object.fromEntries(state.tabs.map(({ id, doc }) => [id, initialView(doc)])),
  );
  const [tool, setTool] = useState<Tool>("pencil");
  const [move, setMove] = useState<MoveOptions>(defaultMove);
  const [selectionOptions, setSelectionOptions] = useState(defaultSelectionOptions);
  const [frameRange, setFrameRange] = useState<string[]>([]);
  const updateFrameRange = useCallback((ids: string[]) => {
    setFrameRange(ids);
    if (ids.length < 2) setMove((old) => old.scope === "selected" ? { ...old, scope: "current" } : old);
  }, []);
  const [brushLibrary, setBrushLibrary] = useState(() => {
    try { return readBrushLibrary(localStorage.getItem(brushKey)); }
    catch { return readBrushLibrary(null); }
  });
  const savedLibrary = useRef(brushLibrary);
  useEffect(() => {
    if (savedLibrary.current === brushLibrary) return;
    try {
      localStorage.setItem(brushKey, JSON.stringify(brushLibrary));
      savedLibrary.current = brushLibrary;
    } catch { tell(label("笔刷设置无法写入本机，关闭后会丢失。", "Brush settings could not be saved on this device."), true); }
  }, [brushLibrary]);
  const brush = useMemo(() => ({ ...(brushLibrary.tools[tool] ?? initialBrush),
    rotation: brushLibrary.tools.select?.rotation ?? initialBrush.rotation }), [brushLibrary.tools, tool]);
  const [fg, setFg] = useState("#26232F");
  const [bg, setBg] = useState("#F4E5C7");
  const [zoom, setZoom] = useState(1);
  const [space, setSpace] = useState(false);
  const [focus, setFocus] = useState(false);
  // Keep the canvas usable on small windows without rewriting the user's saved layout.
  const [sidebarOpen, setSidebarOpen] = useState(() => !window.matchMedia("(max-width: 680px)").matches);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 680px)");
    const resize = () => setSidebarOpen(!narrow.matches);
    narrow.addEventListener("change", resize);
    return () => narrow.removeEventListener("change", resize);
  }, []);
  const [playing, setPlaying] = useState(false);
  const [onionHeld, setOnionHeld] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState<PaletteMode | false>(false);
  const platform = useMemo(() => detectDesktopPlatform(), []);
  const [windowFocused, setWindowFocused] = useState(true);
  const [windowMaximized, setWindowMaximized] = useState(false);
  const [windowFullscreen, setWindowFullscreen] = useState(false);
  const layoutControls = useWorkspaceLayout();
  const { layout, adjust } = layoutControls;
  const timelineHeight = layout.collapseTimeline ? 37 : layout.timeline;
  const cursorStatus = useRef<ShowCursor>(null);
  const updateHover = useCallback<ShowCursor>((point, sample) => {
    cursorStatus.current?.(point, sample);
  }, []);
  const [draft, setDraft] = useState<StrokeDraft | null>(null);
  const committedStroke = useRef<FrameStroke | null>(null);
  const precedingPreview = useRef<StrokePreview | null>(null);
  const [documentDraft, setDocumentDraft] = useState<PixelDocument | null>(null);
  const [floating, setFloating] = useState<FloatingEdit | null>(null);
  const floatRef = useRef<FloatingEdit | null>(null);
  const [opacityDraft, setOpacityDraft] = useState<{ id: LayerId; opacity: number } | null>(null);
  const [referenceDraft, setReferenceDraft] = useState<(Point & { id: LayerId }) | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const [sync, setSync] = useState<Record<string, SyncState>>({});
  const [audioRequested, setAudioRequested] = useState(false);
  const [refBoardOpen, setRefBoardOpen] = useState(false);
  const [recolorPreview, setRecolorPreview] = useState<{ sourceHex: string; targetHex: string } | null>(null);
  const [splashOpen, setSplashOpen] = useState(true);
  const [splashDone, setSplashDone] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [recoveryReady, setRecoveryReady] = useState(!runtime);
  const [tourOpen, setTourOpen] = useState(false);
  const autoTourCheckedRef = useRef(false);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  const [hubMounted, setHubMounted] = useState(false);
  const [hubVisible, setHubVisible] = useState(false);
  const [hub, setHub] = useState<HubState>({ root: null, assets: [], query: "", activity: "idle" });
  const hubRequest = useRef(0);
  const [historyAnchor, setHistoryAnchor] = useState<HTMLElement | null>(null);
  const [comparingSlot, setComparingSlot] = useState<HistorySnapshotSlot | null>(null);
  const [colorPrefs, setColorPrefs] = useState(() => {
    try { return readColorPreferences(localStorage.getItem(colorKey)); }
    catch { return readColorPreferences(null); }
  });
  const savedColors = useRef(colorPrefs);
  useEffect(() => {
    if (savedColors.current === colorPrefs) return;
    try {
      localStorage.setItem(colorKey, JSON.stringify(colorPrefs));
      savedColors.current = colorPrefs;
    } catch { tell(label("颜色偏好无法保存到本机。", "Cannot save local color preferences."), true); }
  }, [colorPrefs]);
  const [stamp, setStamp] = useState<CapturedCustomBrush | null>(null);
  const [textStamp, setTextStamp] = useState<{ pixels: Pixels; w: number; h: number } | null>(null);
  const [macro, setMacro] = useState<bridge.MacroDef | null>(null);
  const [macroLibrary, setMacroLibrary] = useState(() => {
    try { return readMacroLibrary(localStorage.getItem(macroKey)); }
    catch { return readMacroLibrary(null); }
  });
  const groups = useMemo(() => actionGroups(macroLibrary, settings.locale), [macroLibrary, settings.locale]);
  const [recoverySnapshots, setRecoverySnapshots] = useState<RecoverySnapshot[]>([]);
  const [paintReady, setPaintReady] = useState(false);
  const [nativeDialog, setNativeDialog] = useState(false);
  const nativeDialogRef = useRef(false);
  const noticeTimer = useRef(0);
  const view = useRef<ViewActions>(null);
  const timelineHost = useRef<HTMLDivElement>(null);
  const welcomeButton = useRef<HTMLButtonElement>(null);
  const lastPath = useRef<string | null>(null);
  const fileQueues = useRef(new Map<string, Promise<unknown>>());
  const closeState = useRef<CloseState>({ closing: null, quitting: false });
  const recoveryWrites = useRef(new Map<string, number>());
  const [closedTabs, setClosedTabs] = useState<SessionTab[]>([]);
  const [lastSession] = useState(() => {
    try { return runtime ? readSession(localStorage.getItem(SESSION_KEY)) : []; }
    catch { return []; }
  });
  const active = state.tabs.find(({ id }) => id === state.activeTabId);
  const tabId = active?.id ?? "";
  const agent = useAgentDrawings(state.activeTabId, state.tabs, {
    idle: job => keepAgentStream(job.target.id, job.streamId, job),
    interrupted: retainAgentDraft,
    error: error => tell(errorMessage(error), true),
  });
  const drawing = agent.drawings.get(tabId);
  const lastAgentEdit = agentReviews.current.get(tabId);
  const savedStrokes = drawing?.kind === "stream" ? drawing.info.savedOpCount : 0;
  const doc = useMemo(() => active ? currentDoc(active) : null, [active?.doc, active?.activeFrame, active?.activeLayer]);
  const frame = active?.activeFrame ?? 0, layer = active?.activeLayer ?? 0;
  const editor = views[tabId];
  const canvasChecker = editor?.dark == null ? settings.themeChecker : editor.dark ? "dark" : "light";
  const compared = comparingSlot !== null ? active?.historySnapshots[comparingSlot] : null;
  const selection = active?.selection ?? null;
  const editingOutline = selectionOptions.outline && isSelectionTool(tool) && !!selection?.bounds.w;
  const primaryId = doc?.layers[layer]?.id ?? "";
  const picked = editor?.layerSelection?.ids.includes(primaryId) ? editor.layerSelection : { ids: [primaryId], anchor: primaryId };
  const variant = doc?.paletteVariants.some(({ id }) => id === editor?.variant) ? editor.variant : null;
  const title = active?.path ? stem(active.path) : doc?.name ?? "PixelPen";
  const currentSync = sync[tabId];
  const hasProfiles = Boolean(doc?.exportProfiles.length);
  const synced = Boolean(active && doc?.exportProfiles.length && doc.exportProfiles.every(({ id }) => currentSync?.revisions[id] === active.revision));

  function tell(text: string, error = false) {
    clearTimeout(noticeTimer.current);
    setNotice({ text, error });
    noticeTimer.current = window.setTimeout(() => setNotice(undefined), error ? 11000 : 6500);
  }
  const fail = (error: unknown) => tell(errorMessage(error), true);

  function publishSettings(next: Settings) {
    if (next.themeChecker !== settingsRef.current.themeChecker) {
      setViews((previous) => Object.fromEntries(Object.entries(previous).map(([id, view]) => [id, { ...view, dark: null }])));
    }
    settingsRef.current = next;
    setLocale(next.locale);
    document.documentElement.lang = next.locale;
    setSettings(next);
  }

  function changeSettings(next: Settings, options?: { themeOrigin?: ThemeOrigin }) {
    const prevResolved = resolveThemeMode(settingsRef.current.themeMode, systemPrefersLightRef.current);
    const nextResolved = resolveThemeMode(next.themeMode, systemPrefersLightRef.current);
    if (nextResolved !== prevResolved) {
      runThemeTransition(() => {
        flushSync(() => publishSettings(next));
      }, nextResolved, options?.themeOrigin);
    } else {
      publishSettings(next);
    }
    if (runtime) {
      settingsWrites.current = settingsWrites.current.then(() => bridge.saveSettings(next)).catch(fail);
    } else {
      try { localStorage.setItem("pixelpen.settings", JSON.stringify(next)); } catch (error) { fail(error); }
    }
  }

  function toggleAppearance(anchor?: HTMLElement | null) {
    const nextMode = resolveThemeMode(settingsRef.current.themeMode, systemPrefersLightRef.current) === "dark" ? "light" : "dark";
    changeSettings(
      { ...settingsRef.current, themeMode: nextMode },
      { themeOrigin: resolveElementCenter(anchor) },
    );
  }

  useEffect(() => {
    if (!hubOpen) {
      setHubVisible(false);
      return;
    }
    setHubMounted(true);
    let frame2 = 0;
    const frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => setHubVisible(true));
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
    };
  }, [hubOpen]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    setSystemPrefersLight(media.matches);
    const onChange = () => {
      const nextLight = media.matches;
      const prevResolved = resolveThemeMode(settingsRef.current.themeMode, systemPrefersLightRef.current);
      const nextResolved = resolveThemeMode(settingsRef.current.themeMode, nextLight);
      systemPrefersLightRef.current = nextLight;
      if (nextResolved !== prevResolved) {
        runThemeTransition(() => {
          flushSync(() => setSystemPrefersLight(nextLight));
        }, nextResolved);
      } else {
        setSystemPrefersLight(nextLight);
      }
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useLayoutEffect(() => {
    // Keep the native launch color visible until the saved appearance is known.
    if (!settingsLoaded) return;
    document.documentElement.dataset.theme = resolvedTheme;
    document.documentElement.style.colorScheme = resolvedTheme;
  }, [resolvedTheme, settingsLoaded]);

  function rememberPath(path: string) {
    void settingsReady.current.then(() => changeSettings(addRecentFile(settingsRef.current, path)));
  }

  function updateWorkspace(update: (value: WorkspaceState) => WorkspaceState) {
    const next = update(workspace.current);
    workspace.current = next;
    setState(next);
  }

  function tab(id = workspace.current.activeTabId) {
    return workspace.current.tabs.find((item) => item.id === id);
  }

  function patchTab(id: string, update: (value: DocTab) => DocTab) {
    updateWorkspace((value) => {
      const tabs = value.tabs.map((item) => item.id === id ? update(item) : item);
      return tabs.some((item, i) => item !== value.tabs[i]) ? { ...value, tabs } : value;
    });
  }

  function patchEditor(patch: Partial<EditorView>, id = tabId) {
    if (patch.inspector && id === tabId) setSidebarOpen(true);
    setViews((previous) => previous[id] ? { ...previous, [id]: { ...previous[id], ...patch } } : previous);
  }

  function updateDocument(id: string, next: PixelDocument, history: DocTab["history"]) {
    const old = tab(id);
    if (!old) return;
    const differentDimensions = old.doc.width !== next.width || old.doc.height !== next.height;
    if (old.doc.layers !== next.layers && (old.doc.layers.length !== next.layers.length ||
      old.doc.layers.some((node) => !next.layers.some((other) => node.id === other.id)))) {
      patchEditor({ layerSelection: undefined }, id);
    }
    updateWorkspace((state) => markDirty(state, id, { doc: next, history, activeFrame: next.activeFrame, activeLayer: next.activeLayer,
      selection: differentDimensions ? null : old.selection }));
    const changed = tab(id);
    if (changed && !isTabDirty(changed) && recoveryWrites.current.has(id)) clearRecovery(id);
    if (differentDimensions) {
      patchTab(id, (item) => ({ ...item, viewport: { zoom: null, pan: { x: 0, y: 0 } } }));
      setViews((previous) => {
        const view = previous[id];
        if (!view) return previous;
        const tile = view.tile;
        return { ...previous, [id]: { ...view, symmetry: { mode: view.symmetry.mode }, tile: { ...tile,
          light: { ...tile.light, lx: next.width / 2, ly: next.height / 2 } } } };
      });
    }
  }

  function editDocument(apply: (doc: PixelDocument) => PixelDocument, id = tabId, title?: string,
    beforeUpdate?: (next: PixelDocument) => void) {
    const item = tab(id);
    if (!item) return false;
    try {
      const before = currentDoc(item);
      const after = apply(before);
      if (after === before) return true;
      const rasters = referencedCelIds(after).length;
      if (rasters || after.layers.some(({ kind }) => kind === "raster") || !after.layers.some(({ kind }) => kind === "tilemap")) {
        checkCanvasBudget(after.width, after.height, rasters);
      }
      const command = documentDiff(before, after);
      if (!command) return true;
      beforeUpdate?.(after);
      updateDocument(id, after, item.history.record(command, { label: title }));
      return true;
    } catch (error) { fail(error); return false; }
  }

  function historyStep(redo: boolean) {
    if (drawing && !redo) { drawing.cancel(); return; }
    const transforming = !!floatRef.current;
    const cancelled = view.current?.cancel();
    setFloat(null);
    if (transforming || (cancelled && (tool === "fill" || tool === "wand"))) { view.current?.focus(); return; }
    const item = tab();
    if (!item) return;
    const before = currentDoc(item);
    const result = redo ? item.history.redo(before) : item.history.undo(before);
    if (result.doc !== before) {
      patchEditor({ solo: null }, item.id);
      updateDocument(item.id, result.doc, result.history);
    }
    view.current?.focus();
  }

  function jumpHistory(index: number) {
    view.current?.cancel();
    setFloat(null);
    setPlaying(false);
    setComparingSlot(null);
    const item = tab();
    if (!item) return;
    const doc = currentDoc(item);
    const result = item.history.jumpToHistory(doc, index);
    if (result.history !== item.history) {
      patchEditor({ solo: null }, item.id);
      updateDocument(item.id, result.doc, result.history);
    }
  }

  function changeCell(index: number, layerId?: string, id = tabId, pause = true) {
    if (pause) {
      settle();
      setPlaying(false);
    }
    if (layerId !== undefined) patchEditor({ layerSelection: undefined, locatedLayer: undefined }, id);
    patchTab(id, (item) => {
      const activeFrame = clamp(index, 0, item.doc.frames.length - 1);
      const target = layerId ? item.doc.layers.findIndex(({ id }) => id === layerId) : -1;
      const activeLayer = target >= 0 ? target : item.activeLayer;
      return activeFrame === item.activeFrame && activeLayer === item.activeLayer ? item : { ...item, activeFrame, activeLayer };
    });
  }

  function locate(target: Destination) {
    if (target.kind === "layer") {
      changeCell(frame, target.layerId);
      setFocus(false);
      patchEditor({ inspector: "paint", locatedLayer: { id: target.layerId } });
    } else {
      changeCell(target.index);
      if (target.kind === "tag") patchEditor({ timelineTag: target.tagId, previewLoop: undefined });
    }
  }

  function selectLayer(id: LayerId, toggle = false, range = false, order?: LayerId[]) {
    if (!doc) return;
    const next = pickLayers(order ?? layerOrder(doc.layers).map((node) => node.id), picked, id, toggle, range);
    changeCell(frame, next.ids.includes(id) ? id : next.ids.at(-1)!);
    patchEditor({ layerSelection: next });
  }

  function layerAction(action: LayerAction, ids = picked.ids) {
    if (!doc) return;
    settle();
    setPlaying(false);
    const titles = {
      group: label("编组", "Group layers"), ungroup: label("解组", "Ungroup layers"),
      duplicate: label("复制图层", "Duplicate layers"), delete: label("删除图层", "Delete layers"),
      locked: label("切换图层锁定", "Toggle layer locks"), visible: label("切换图层可见性", "Toggle visibility"),
    };
    let changed: LayerSelection | undefined;
    const ok = editDocument((base) => {
      const result = applyLayerAction(base, ids, action, label("图层组", "Group"));
      changed = { ids: result.ids, anchor: result.doc.layers[result.doc.activeLayer].id };
      return result.doc;
    }, tabId, titles[action]);
    if (ok && changed) patchEditor({ layerSelection: changed });
  }

  function beginLayerMove(point: Point, menu: Point | null, toggle: boolean) {
    if (!doc) return;
    if (editor?.pbr && editor.pbr.channel !== "diffuse") {
      tell(label("请先切换到基础色通道。", "Switch to the diffuse channel first.")); return;
    }
    const hits = hitLayers(doc, point);
    if (menu) {
      if (hits.length) showMenu(menu, hits.map((node) => ({
        text: node.name, checked: picked.ids.includes(node.id), action: () => selectLayer(node.id, toggle),
      })));
      else tell(label("此处没有可移动的图层", "No movable layer here"));
      return;
    }
    if (toggle) {
      if (hits.length) selectLayer(hits[0].id, true);
      return;
    }
    let ids = picked.ids;
    if (move.auto) {
      if (!hits.length) return;
      if (!movableLayers(doc, ids).includes(hits[0].id)) {
        ids = [hits[0].id];
        selectLayer(ids[0]);
      }
    }
    return ids;
  }

  function commitLayerMove(ids: LayerId[], delta: Point) {
    if (!doc || (!delta.x && !delta.y)) return;
    const moveFrames = move.scope === "all" ? doc.frames.map((frame) => frame.id)
      : move.scope === "selected" && frameRange.length ? frameRange : [doc.frames[frame].id];
    if (editor?.pbr && editor.pbr.channel !== "diffuse" || !movableLayers(doc, ids).length) {
      tell(label("请选择可移动的栅格图层。", "Select a movable raster layer.")); return;
    }
    setPlaying(false);
    editDocument((base) => movePixels(base, ids, moveFrames, delta), tabId, label("移动图层", "Move layers"));
  }

  function renameLayer(id: LayerId | null) {
    if (id === null) {
      patchEditor({ renamingLayer: null });
      return;
    }
    changeCell(frame, id);
    setSpace(false);
    setFocus(false);
    patchEditor({ inspector: "paint", renamingLayer: id });
  }

  const closeMenu = useCallback(() => setMenu(null), []);
  const showMenu: OpenMenu = (anchor, items, source = "control") => {
    if (anchor instanceof HTMLElement) {
      const rect = anchor.getBoundingClientRect();
      const align = anchor.closest('.controls[data-dock="right"]') ? "right" : undefined;
      setMenu({
        x: rect.left,
        y: rect.bottom + 3,
        anchorRect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        align,
        items,
        source,
      });
    } else setMenu({ ...anchor, items, source });
  };
  const hoverMenu: OpenMenu = (anchor, items) => {
    if (menu?.source === "titlebar") showMenu(anchor, items, "titlebar");
  };
  function showModal(next: Modal) {
    settle();
    setSpace(false);
    setPlaying(false);
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setModal(next);
  }
  function closeModal() {
    if (modal?.kind === "confirm") modal.resolve("cancel");
    setModal(null);
  }
  function setFloat(value: FloatingEdit | null) {
    floatRef.current = value;
    setFloating(value);
  }
  function settle() {
    view.current?.settle();
    dropFloat();
  }
  function resetActiveTools() {
    settle();
    setPlaying(false);
    updateHover(null);
    setDraft(null);
    setDocumentDraft(null);
    setFrameRange([]);
    setMove((old) => old.scope === "current" ? old : { ...old, scope: "current" });
    setOpacityDraft(null);
    setReferenceDraft(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setVisualDiff(null);
    setRecolorPreview(null);
    setSpace(false);
    committedStroke.current = null;
    precedingPreview.current = null;
  }
  function switchDocument(id: string) {
    resetActiveTools();
    updateWorkspace((previous) => switchTab(previous, id));
  }
  function addDocument(doc: PixelDocument, path: string | null, dirty: boolean, id: string = crypto.randomUUID(), diskVersion?: string) {
    resetActiveTools();
    const existingNames = workspace.current.tabs
      .filter((item) => item.id !== id)
      .map(tabTitle);
    const uniqueName = path ? doc.name : uniqueDocumentName(doc.name, existingNames);
    const finalDoc = uniqueName === doc.name ? doc : { ...doc, name: uniqueName };
    setViews((previous) => ({ ...previous, [id]: initialView(finalDoc) }));
    updateWorkspace((previous) => openTab(previous, { id, doc: finalDoc, path, diskVersion, dirty }));
  }

  function rememberColor(value: string) {
    setColorPrefs((old) => old.recent[0] === value ? old : { ...old, recent: pushRecentColor(old.recent, value) });
  }
  function pickColor(value: string, secondary: boolean, remember = true) {
    const pbr = editor?.pbr;
    if (pbr && !secondary && (pbr.channel === "normal" || pbr.channel === "emission")) {
      patchEditor({ pbr: { ...pbr, [pbr.channel === "normal" ? "normalColor" : "emissionColor"]: normalizedColor(value).slice(0, 7) } });
    } else {
      const hex = normalizedColor(value);
      if (secondary) setBg(hex); else setFg(hex);
      if (remember) rememberColor(hex);
    }
  }

  function pickTool(next: Tool) {
    if (next !== tool) settle();
    setTool(next);
    if (settingsLoaded && settingsRef.current.lastTool !== next) {
      changeSettings({ ...settingsRef.current, lastTool: next });
    }
    view.current?.focus();
  }

  function patchBrush(change: Partial<BrushSettings>, target: Tool = tool) {
    setBrushLibrary((old) => changeToolBrush(old, change.rotation ? "select" : target, change));
  }
  function stepBrush(delta: number) {
    const scatter = tool === "spray" || tool === "jumble";
    const key = scatter ? "sprayRadius" : "width";
    setBrushLibrary((old) => changeToolBrush(old, tool, {
      [key]: Math.max(scatter ? 2 : 1, Math.min(32, (old.tools[tool] ?? initialBrush)[key] + delta)),
    }));
  }
  function setSelection(value: SelectionMask, id = tabId) {
    patchTab(id, (item) => item.selection === value ? item : { ...item, selection: value });
  }
  function swapColors() { setFg(bg); setBg(fg); }

  const blank = useMemo(() => blankPixels(doc?.width ?? 1, doc?.height ?? 1), [doc?.width, doc?.height]);
  const target = useMemo<PaintTarget | null>(() => {
    if (!doc || !editor) return null;
    const id = doc.frames[frame].id;
    const channel = editor.pbr?.channel;
    const material = channel && channel !== "diffuse" && materialChannelEnabled(doc, channel) ? channel : undefined;
    const item = doc.layers[layer];
    if (!material && (item.kind !== "raster" || isLayerEffectivelyLocked(doc.layers, layer) || !isLayerEffectivelyVisible(doc.layers, layer))) return null;
    const layerId = material ? null : item.id;
    const { id: celId, buffer } = pixelsForFrame(doc, id, layerId, material);
    return { frameId: id, layerId, celId, pixels: buffer ?? blank, alphaLock: !material && item.alphaLock, channel: material };
  }, [doc, frame, layer, editor?.pbr?.channel, blank]);

  function commitPaint(target: PaintTarget, pixels: Pixels, id = tabId, region?: Rect, color?: string) {
    const item = tab(id);
    if (!item) return;
    const { frameId, layerId, celId } = target;
    const before = item.doc;
    const doc = currentDoc(item);
    const frame = doc.frames.find(({ id }) => id === frameId);
    if (!frame || (layerId !== null && !doc.layers.some(({ id }) => id === layerId))) return;
    const stored = pixelsForFrame(doc, frameId, layerId, target.channel);
    if (stored.id !== celId || (stored.buffer && stored.buffer !== target.pixels)) return;
    const dirty = region ?? changedBounds(target.pixels, pixels, doc.width, doc.height);
    if (!dirty) return;
    function rememberComposite(next: PixelDocument) {
      const cache = preparedStroke;
      if (!cache || cache.doc !== before || cache.layerId !== layerId || cache.doc.frames[cache.frame].id !== frameId
        || documentDraft || opacityDraft || referenceDraft) return;
      const previous = precedingPreview.current?.cache === cache && precedingPreview.current.target === target
        ? precedingPreview.current : null;
      // A shape can shrink after the last preview, so a final patch relative to the base
      // cannot bound every pixel that must be removed from the previous preview.
      const bounds = previous ? undefined : dirty;
      const diffuse = cache.diffuse.render(pixels, previous?.diffuse, bounds);
      const visual = cache.visual?.render(pixels, previous?.visual, bounds);
      const basedDiffuse = cache.diffuse.rebase(next, diffuse);
      const basedVisual = visual && cache.visual?.rebase(next, visual);
      if (!basedDiffuse || (cache.visual && !basedVisual)) return;
      const patch = { previous: (previous?.visual ?? previous?.diffuse ?? cache.visual?.base ?? cache.diffuse.base).pixels,
        regions: (visual ?? diffuse).regions };
      committedStroke.current = { ...cache, doc: next, diffuse: basedDiffuse, visual: basedVisual ?? undefined, patch };
    }
    if (layerId === null) {
      editDocument((doc) => writeMaterialCel(doc, target.channel ?? "normal", frameId, pixels), id, toolName(tool));
    } else if (celId) {
      const command = captureCelPatch(doc, celId, dirty, target.pixels, pixels);
      if (!command) return;
      const result = item.history.execute(doc, command, { label: toolName(tool) });
      rememberComposite(result.doc);
      updateDocument(id, result.doc, result.history);
    } else {
      const newId = "cel_" + crypto.randomUUID();
      editDocument((doc) => {
        const celStore = new Map(doc.celStore);
        celStore.set(newId, pixels);
        return { ...doc, celStore, frames: doc.frames.map((item) => item.id === frameId
          ? { ...item, cels: { ...item.cels, [layerId]: newId } } : item) };
      }, id, toolName(tool), rememberComposite);
    }
    if (color && !target.channel) rememberColor(color);
  }

  function beginFloat(useAll = false, copy = false): FloatingEdit | null {
    if (floatRef.current) return floatRef.current;
    if (!doc) return null;
    if (!target) {
      tell(label("请选择可见且未锁定的像素图层。", "Select a visible, unlocked raster layer."));
      return null;
    }
    if (target.alphaLock) { tell(label("请先关闭当前图层的 Alpha Lock。", "Disable Alpha Lock on the current layer first.")); return null; }
    const mask = selection ?? (useAll ? rectangleSelection(fullCanvas(doc), doc.width, doc.height) : null);
    if (!mask?.bounds.w) return null;
    const image = extractFloating(target.pixels, doc.width, doc.height, mask);
    if (!image) return null;
    const edit = { image, target, cut: copy ? null : mask };
    setPlaying(false);
    setFloat(edit);
    return edit;
  }

  function dropFloat() {
    const edit = floatRef.current;
    const item = tab();
    if (!edit || !item) return;
    setFloat(null);
    const { width, height } = item.doc;
    try {
      const next = commitFloating(edit.target.pixels, width, height, edit.image, { cut: edit.cut });
      commitPaint(edit.target, next.pixels, item.id);
      setSelection(next.selection, item.id);
    } catch (error) { fail(error); }
  }

  function transform(action: TransformAction) {
    if (action === "apply") { dropFloat(); view.current?.focus(); return; }
    if (action === "cancel") { setFloat(null); view.current?.focus(); return; }
    if (!doc) return;
    if (typeof action === "object" && "align" in action && !floatRef.current && editingOutline && selection) {
      const delta = alignmentDelta(selection.bounds, action.align, doc.width, doc.height);
      setSelection(moveOutline(selection, delta, doc.width, doc.height));
      view.current?.focus();
      return;
    }
    const edit = beginFloat(true, action === "copy");
    if (!edit) return;
    const { image, aspect } = edit;
    const b = image.bounds;
    if (action === "link") {
      setFloat({ ...edit, aspect: aspect ? undefined : b.w / b.h });
    } else if (typeof action === "object") {
      if ("align" in action) {
        const delta = alignmentDelta(b, action.align, doc.width, doc.height);
        setFloat({ ...edit, image: translateFloating(image, delta.x, delta.y) });
      } else {
        const { field, value } = action;
        const next = field === "x" || field === "y"
          ? translateFloating(image, field === "x" ? value - b.x : 0, field === "y" ? value - b.y : 0)
          : scaleFloating(image, resizeBounds(b, "se", { x: field === "w" ? value - b.w : 0, y: field === "h" ? value - b.h : 0 }, aspect));
        setFloat({ ...edit, image: next });
        return;
      }
    } else if (action === "cw" || action === "ccw") {
      setFloat({ ...edit, image: rotateFloatingQuarter(image, action === "cw" ? 1 : -1), aspect: aspect && 1 / aspect });
    } else if (action === "x" || action === "y") {
      setFloat({ ...edit, image: flipFloating(image, action === "x" ? "horizontal" : "vertical") });
    }
    view.current?.focus();
  }

  async function choose<T>(select: () => Promise<T>) {
    if (nativeDialogRef.current) return undefined;
    nativeDialogRef.current = true;
    setNativeDialog(true);
    setSpace(false);
    try { return await select(); }
    finally { nativeDialogRef.current = false; setNativeDialog(false); }
  }

  function enqueueFile<T>(id: string, execute: () => Promise<T>) {
    const queue = fileQueues.current;
    const previous = queue.get(id);
    const next = (previous ? previous.catch(() => {}) : Promise.resolve()).then(execute);
    queue.set(id, next);
    return next.finally(() => { if (queue.get(id) === next) queue.delete(id); });
  }

  async function syncDocument(snapshot: DocTab, path: string | null, automatic: boolean) {
    const doc = currentDoc(snapshot);
    setSync((previous) => ({ ...previous, [snapshot.id]: { revisions: previous[snapshot.id]?.revisions ?? {}, running: true } }));
    try {
      const result = automatic
        ? await invoke<SyncResult[]>("sync_all_profiles", bridge.encodeProjectPacket(doc, path ?? undefined))
        : await syncEach(doc, path);
      const text = syncDescription(result);
      const unsuccessful = result.some(({ success }) => !success);
      setSync((previous) => {
        const revisions = { ...previous[snapshot.id]?.revisions };
        for (const { profileId, success } of result) {
          if (success) revisions[profileId] = snapshot.revision;
          else delete revisions[profileId];
        }
        return { ...previous, [snapshot.id]: { revisions, running: false, error: unsuccessful ? text : undefined } };
      });
      tell((automatic ? label("已保存 · ", "Saved · ") : unsuccessful ? label("同步结果 · ", "Sync result · ") : label("已同步 · ", "Synced · ")) + text, unsuccessful);
    } catch (error) {
      const text = errorMessage(error);
      setSync((previous) => ({ ...previous, [snapshot.id]: { running: false,
        revisions: previous[snapshot.id]?.revisions ?? {}, error: text } }));
      tell((automatic ? label("已保存，自动同步失败 · ", "Saved, auto-sync failed · ") : label("同步失败 · ", "Sync failed · ")) + text, true);
    }
  }

  async function syncEach(doc: PixelDocument, path: string | null) {
    const results: SyncResult[] = [];
    for (const profile of doc.exportProfiles) {
      try { results.push(await exportOne(doc, path, profile)); }
      catch (error) {
        results.push({ profileId: profile.id, profileName: profile.name, success: false,
          elapsedMs: 0, files: [], error: errorMessage(error) });
      }
    }
    return results;
  }

  function requestSync() {
    settle();
    const item = tab();
    if (!item?.doc.exportProfiles.length) return;
    void enqueueFile(item.id, async () => {
      const current = tab(item.id);
      if (current?.doc.exportProfiles.length) await syncDocument(current, current.path, false);
    }).catch(fail);
  }

  function clearRecovery(id: string) {
    recoveryWrites.current.delete(id);
    if (runtime) void bridge.clearRecoverySnapshot(id).catch(fail);
  }

  async function saveTabRecovery(item: DocTab) {
    recoveryWrites.current.set(item.id, item.revision);
    try {
      await bridge.saveRecoverySnapshot(item.id, currentDoc(item));
    } catch (error) {
      if (recoveryWrites.current.get(item.id) === item.revision) recoveryWrites.current.delete(item.id);
      throw error;
    }
  }

  function flagConflict(id: string, path: string) {
    const item = tab(id);
    if (!item?.path || pathKey(item.path) !== pathKey(path)) return;
    patchTab(id, (value) => ({ ...value, diskConflict: true }));
    setShowConflicts(true);
  }

  function openSaves(focusId?: string) {
    if (!runtime) return;
    showModal({ kind: "saves", focusId });
  }

  // A manual save during a stream captures exactly what is on screen at the
  // shortcut. The dialog must not block new strokes or change the target path.
  async function saveDrawingCopy(item: DocTab, job: StreamDrawing): Promise<boolean> {
    const name = (item.path ? stem(item.path) : item.doc.name) + label(" · 作画进度", " · Progress");
    const path = await choose(() => chooseSave(name, PROJECT_EXTENSION, label("保存当前作画进度副本", "Save drawing progress as a copy"),
      item.path ?? lastPath.current));
    if (!path) return false;
    if (workspace.current.tabs.some(other => other.path && pathKey(other.path) === pathKey(path))) {
      throw new Error(label("请另选文件，避免覆盖正在编辑的工程。", "Choose a different file to avoid overwriting an open project."));
    }
    await bridge.saveProject(path, pointCopy(job.strokes.preview, ""));
    rememberPath(path);
    tell(label("已保存作画进度副本 · ", "Saved a copy of drawing progress · ") + basename(path));
    return true;
  }

  function saveDocument(id: string, as = false): Promise<boolean> {
    const item = tab(id);
    const job = agent.current(id);
    const save = item && job?.kind === "stream" && job.info.opCount ? saveDrawingCopy(item, job) : writeDocument(id, as);
    return save.catch((error) => {
      if (error === bridge.FILE_CHANGED) openSaves(id);
      else fail(error);
      return false;
    });
  }

  function writeDocument(id: string, as = false, reviewed?: { path: string; revision: number; version: string }, batchRevision?: number): Promise<boolean> {
    if (id === workspace.current.activeTabId) settle();
    return enqueueFile(id, async () => {
      const original = tab(id);
      if (!original || (batchRevision !== undefined && (!canBatchSave(original) || original.revision !== batchRevision))) return false;
      const streaming = agent.current(id);
      if (streaming?.kind === "stream" && streaming.info.opCount) {
        throw new Error(label("草稿已实时保存。要立即写入工程，请先选择「保留已画部分并结束」。",
          "Draft autosaved. Choose Keep current strokes and finish to save the project now."));
      }
      const path = !as && original.path ? original.path
        : await choose(() => chooseSave(original.path ? stem(original.path) : original.doc.name, PROJECT_EXTENSION, label("保存工程", "Save project"), original.path ?? lastPath.current));
      const snapshot = tab(id);
      if (!path || !snapshot || (batchRevision !== undefined && snapshot.revision !== batchRevision)) return false;
      if (workspace.current.tabs.some(other => other.id !== id && other.path && pathKey(other.path) === pathKey(path))) {
        throw new Error(label("该文件已在另一个标签中打开，请另选文件。", "This file is open in another tab. Choose a different file."));
      }
      const same = snapshot.path && pathKey(snapshot.path) === pathKey(path);
      if (reviewed && (reviewed.path !== path || reviewed.revision !== snapshot.revision)) {
        throw new Error(label("工程已变化，请重新核对。", "The project changed. Review it again."));
      }
      if (same && snapshot.diskConflict && !reviewed) throw bridge.FILE_CHANGED;
      const doc = currentDoc(snapshot);
      let diskVersion: string;
      try {
        diskVersion = await bridge.saveProject(path, doc, same ? reviewed?.version ?? snapshot.diskVersion : undefined);
      } catch (error) {
        if (same && error === bridge.FILE_CHANGED) flagConflict(id, path);
        if (!same && error === bridge.FILE_CHANGED) throw new Error(errorMessage(error));
        throw error;
      }
      diffBaselineRef.current.set(id, {
        width: doc.width,
        height: doc.height,
        pixels: compositeFrame(doc, snapshot.activeFrame, { forExport: true }),
        frameId: doc.frames[snapshot.activeFrame].id,
        label: label("上次保存", "Last saved"),
      });
      if (runtime) void bridge.markSelfSavedPath(path).catch(() => {});
      lastPath.current = path;
      rememberPath(path);
      updateWorkspace((previous) => markSaved(previous, id, { revision: snapshot.revision, point: snapshot.history.point, path, diskVersion }));
      const latest = tab(id);
      if (latest && !isTabDirty(latest)) clearRecovery(id);
      if (doc.exportProfiles.some(({ autoSyncOnSave }) => autoSyncOnSave)) {
        tell(label("已保存 · 正在同步 ", "Saved · Syncing ") + basename(path));
        await syncDocument(snapshot, path, true);
      } else tell(label("已保存 · ", "Saved · ") + basename(path));
      return true;
    });
  }

  async function openFile(path: string, relocatedFrom?: string) {
    const remember = () => {
      if (!relocatedFrom) return rememberPath(path);
      const next = changeRecentFile(settingsRef.current, relocatedFrom, { relocatedTo: path });
      changeSettings(addRecentFile(next, path));
    };
    const compare = pathKey(path);
    const isOpen = () => workspace.current.tabs.find(({ path }) => path && pathKey(path) === compare);
    const existing = isOpen();
    if (existing) { switchDocument(existing.id); remember(); return; }
    const aseprite = /\.ase(?:prite)?$/i.test(path);
    const gif = /\.gif$/i.test(path);
    const { doc, diskVersion } = aseprite || gif
      ? { doc: await (aseprite ? bridge.importAseprite(path) : bridge.importGif(path)), diskVersion: undefined }
      : await bridge.openProjectFile(path);
    const opened = isOpen();
    if (opened) { switchDocument(opened.id); remember(); return; }
    const imported = aseprite || gif || /\.png$/i.test(path);
    lastPath.current = path;
    addDocument(doc, imported ? null : path, imported, undefined, diskVersion);
    remember();
    if (imported) tell(label("已导入为可编辑工程 · ", "Imported as an editable project · ") + basename(path));
  }

  function requestOpen(exts: string[] = OPEN_EXTENSIONS) {
    if (nativeDialogRef.current || !runtime) return;
    settle();
    void choose(() => open({ multiple: true, filters: [{ name: "PixelPen", extensions: exts }] }))
      .then(async (paths) => {
        const errors: string[] = [];
        for (const path of paths ?? []) {
          try { await openFile(path); }
          catch (error) { errors.push(basename(path) + " · " + errorMessage(error)); }
        }
        if (errors.length) tell(errors.join(" / "), true);
      }).catch(fail);
  }

  function showRecentActions(anchor: Parameters<OpenMenu>[0], { path, pinned }: RecentFile) {
    showMenu(anchor, [
      { text: pinned ? label("取消固定", "Unpin") : label("固定到顶部", "Pin to top"), icon: Pin,
        action: () => changeSettings(changeRecentFile(settingsRef.current, path, "pin")) },
      { text: label("在文件夹中显示", "Show in folder"), icon: Folder, disabled: !runtime,
        action: () => { void bridge.revealProjectFile(path).catch(fail); } },
      { text: label("重新定位并打开…", "Relocate and open…"), icon: FolderOpen, disabled: !runtime,
        action: () => {
          void choose(() => open({ multiple: false, title: label("重新定位 · ", "Locate ") + basename(path),
            filters: [{ name: "PixelPen", extensions: OPEN_EXTENSIONS }] }))
            .then(next => next ? openFile(next, path) : undefined).catch(fail);
        } },
      null,
      { text: label("从最近项目移除", "Remove from recent projects"), icon: X,
        action: () => changeSettings(changeRecentFile(settingsRef.current, path, "remove")) },
    ]);
  }

  async function protect(id: string) {
    if (id === workspace.current.activeTabId) settle();
    await fileQueues.current.get(id)?.catch(() => {});
    const current = tab(id);
    if (!current || !isTabDirty(current)) return true;
    const answer = await new Promise<Answer>((resolve) => setModal({
      kind: "confirm", name: current.path ? stem(current.path) : current.doc.name, resolve,
    }));
    if (answer === "cancel") return false;
    if (answer === "discard") {
      if (tab(id)?.revision === current.revision) return true;
      tell(label("确认期间工程已变化，已保留标签。", "The project changed during confirmation. Keeping this tab open."));
      return false;
    }
    if (!await saveDocument(id)) return false;
    if (tab(id) && isTabDirty(tab(id)!)) {
      tell(label("保存期间又收到更改，标签仍保持打开。", "Changes arrived while saving; keeping tab open."));
      return false;
    }
    return true;
  }

  function removeDocument(id: string) {
    const item = tab(id);
    if (!item) return;
    // Reopen from disk only. Explicitly discarded edits stay discarded.
    if (item.path) {
      const saved = sessionTab(item, true);
      setClosedTabs((items) => [saved, ...items.filter(t => t.path !== saved.path)].slice(0, 10));
    }
    if (workspace.current.activeTabId === id) {
      resetActiveTools();
      setFloat(null);
    }
    agent.forget(id);
    agentReviews.current.delete(id);
    diffBaselineRef.current.delete(id);
    updateWorkspace((previous) => closeTab(previous, id));
    setViews((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    setSync((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    clearRecovery(id);
  }

  async function reopenClosed() {
    const saved = closedTabs[0];
    if (!saved?.path) return;
    await openFile(saved.path);
    const opened = tab();
    if (opened?.path && pathKey(opened.path) === pathKey(saved.path)) {
      patchTab(opened.id, (item) => restoreView(item, saved));
      setClosedTabs((items) => items.filter(t => t !== saved));
    }
  }

  function requestClose(id = tabId) {
    if (!id || closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modal) return;
    closeState.current.closing = id;
    agent.interrupt(id);
    void protect(id).then((yes) => { if (yes) removeDocument(id); }).catch(fail)
      .finally(() => { closeState.current.closing = null; });
  }

  function stepTab(step: -1 | 1) {
    const id = adjacentTab(workspace.current.tabs, workspace.current.activeTabId, step);
    if (id) switchDocument(id);
  }

  function closeSavedNeighbors(id: string, rightOnly: boolean) {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modal) return;
    settle();
    const neighbors = cleanNeighbors(workspace.current.tabs, id, rightOnly, fileQueues.current).filter(item => !agent.current(item.id));
    if (neighbors.some((item) => item.id === workspace.current.activeTabId)) switchDocument(id);
    for (const item of neighbors) removeDocument(item.id);
    tell(label("已关闭保存完毕的工程 · ", "Closed saved projects · ") + neighbors.length);
  }

  function projectList(): MenuItem[] {
    return state.tabs.map(item => {
      const job = agent.drawings.get(item.id);
      const status = job ? label("作画中", "Drawing") : agent.unseen.has(item.id) ? label("已画好", "Drawn")
        : agent.assigned === item.id ? label("已指定", "Assigned") : "";
      return {
        text: tabTitle(item) + (isTabDirty(item) ? " •" : "") + (status ? " · " + status : ""),
        icon: job ? Pencil : agent.assigned === item.id ? Pin : FileImage, checked: item.id === tabId,
        action: () => { if (item.id !== tabId) switchDocument(item.id); },
      };
    });
  }
  function tabMenu(item: DocTab): MenuItem[] {
    const id = item.id;
    const count = (right: boolean) => cleanNeighbors(state.tabs, id, right, fileQueues.current).filter(item => !agent.current(item.id)).length;
    const job = agent.drawings.get(id);
    const agentOptions: MenuItem[] = runtime ? [
      { text: agent.assigned === id ? label("取消指定作画标签", "Unassign Agent tab") : label("指定为 Agent 作画标签", "Assign tab to Agent"),
        icon: Pin, action: () => agent.assign(agent.assigned === id ? null : id) },
      { text: label("复制此标签的作画指令", "Copy drawing instructions"), icon: Copy, action: () => {
        const current = tab(id);
        if (current) void navigator.clipboard.writeText(agentHandoff(current, agentReadOnlyRef.current))
          .then(() => tell(label("已复制作画指令 · ", "Copied instructions · ") + tabTitle(current))).catch(fail);
      } },
    ] : [];
    if (job) agentOptions.push(
      job.kind === "stream"
        ? { text: label("保留已画部分并结束", "Keep current strokes and finish"), icon: Check, action: () => keepAgentStream(id, job.streamId) }
        : { text: label("立即完成作画", "Finish drawing now"), icon: SkipForward, action: job.skip },
      { text: label("取消本次作画", "Cancel drawing"), icon: Square, action: job.cancel },
    );
    if (agentOptions.length) agentOptions.push(null);
    return [
      ...agentOptions,
      { text: t("common.save"), icon: Save, action: () => { void saveDocument(id); }, disabled: !runtime },
      { text: label("另存为…", "Save as…"), icon: Save, action: () => { void saveDocument(id, true); }, disabled: !runtime },
      { text: item.diskConflict ? label("核对磁盘版本…", "Review disk version…") : label("批量保存…", "Save multiple projects…"),
        icon: item.diskConflict ? AlertTriangle : Layers, action: () => openSaves(id), disabled: !runtime },
      null,
      { text: label("关闭标签", "Close tab"), icon: X, action: () => requestClose(id) },
      { text: label("关闭其他已保存标签", "Close other saved tabs"), disabled: !count(false), action: () => closeSavedNeighbors(id, false) },
      { text: label("关闭右侧已保存标签", "Close saved tabs to the right"), disabled: !count(true), action: () => closeSavedNeighbors(id, true) },
      null,
      { text: label("重新打开关闭的工程", "Reopen closed project"), icon: RotateCcw, disabled: !closedTabs.length,
        keys: shortcut("reopen"), action: () => { void reopenClosed().catch(fail); } },
    ];
  }

  function requestQuit() {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modal) return;
    closeState.current.quitting = true;
    agent.interruptAll();
    settle();
    void (async () => {
      const approved = new Map<string, number>();
      for (const item of workspace.current.tabs) {
        if (!await protect(item.id)) return;
        const latest = tab(item.id);
        if (latest) approved.set(item.id, latest.revision);
      }
      const tabs = workspace.current.tabs;
      if (tabs.some((item) => approved.get(item.id) !== item.revision)) {
        tell(label("关闭期间又收到更改，工程仍保持打开。", "Changes arrived while closing; keeping projects open."));
        return;
      }
      await finishSession(tabs);
      await getCurrentWindow().destroy();
    })().catch(fail).finally(() => { closeState.current.quitting = false; });
  }

  async function recover(ids: string[], discard: boolean, versions: Record<string, number>) {
    let activeId: string | undefined;
    const errors: string[] = [];
    for (const id of ids) {
      const snapshot = recoverySnapshots.find(item => item.docId === id);
      if (!snapshot) continue;
      try {
        if (discard) {
          if (!snapshot.path) await bridge.clearRecoverySnapshot(id);
        } else {
          if (snapshot.path) await openFile(snapshot.path);
          else {
            const recovered = await bridge.loadRecoverySnapshot(id, versions[id] ?? snapshot.version ?? 0);
            addDocument(id.startsWith("agent-") ? pointCopy(recovered, label(" · Agent 草稿", " · Agent draft")) : recovered, null, true, id);
            tell(label("已恢复为未保存副本 · ", "Recovered as an unsaved copy · ") + recovered.name);
          }
          const saved = lastSession.find(item => item.id === id);
          const opened = tab();
          if (saved && opened) {
            patchTab(opened.id, item => restoreView(item, saved));
            if (saved.active) activeId = opened.id;
          }
        }
        setRecoverySnapshots((previous) => previous.filter(({ docId }) => docId !== id));
      } catch (error) { errors.push([snapshot.name, errorMessage(error)].filter(Boolean).join(" · ")); }
    }
    if (activeId && tab(activeId)) switchDocument(activeId);
    if (!errors.length) setModal(null);
    return errors;
  }

  function rememberSession(exiting = false) {
    try {
      const current = !exiting && settingsRef.current.recoveryIntervalSec ? sessionTabs(workspace.current) : [];
      const items = sessionWithPending(current, lastSession, recoverySnapshots);
      if (items.length) localStorage.setItem(SESSION_KEY, JSON.stringify(items));
      else localStorage.removeItem(SESSION_KEY);
    } catch { /* Snapshot archives remain usable when web storage is unavailable. */ }
  }

  async function finishSession(tabs: readonly DocTab[]) {
    const changed = () => tabs.length !== workspace.current.tabs.length || tabs.some(t => tab(t.id)?.revision !== t.revision);
    const message = label("关闭期间工程已变化，已保留工作区。", "The workspace changed and was kept open.");
    if (changed()) throw new Error(message);
    recoveryWrites.current.clear();
    await Promise.all(tabs.map(({ id }) => bridge.clearRecoverySnapshot(id)));
    if (changed()) {
      if (settingsRef.current.recoveryIntervalSec) recoveryTick();
      throw new Error(message);
    }
    if (recoveryReady) rememberSession(true);
  }

  function recoveryTick() {
    if (recoveryReady) rememberSession();
    for (const item of workspace.current.tabs) {
      if (!isTabDirty(item) || recoveryWrites.current.get(item.id) === item.revision) continue;
      void saveTabRecovery(item).catch(fail);
    }
  }

  function replacePendingUpdate(next: Update | null) {
    const previous = pendingUpdateRef.current;
    pendingUpdateRef.current = next;
    if (previous && previous !== next) void previous.close().catch(() => {});
  }

  async function ensureInstallInfo(): Promise<InstallInfo | null> {
    if (!runtime) return null;
    if (installInfoRef.current) return installInfoRef.current;
    const info = await bridge.updateInstallInfo();
    installInfoRef.current = info;
    setInstallInfo(info);
    return info;
  }

  async function runUpdateCheck(silent: boolean) {
    if (!runtime) {
      if (!silent) {
        setUpdateState({
          kind: "error",
          message: label("仅桌面客户端支持检查更新。", "Update checks are only available in the desktop app."),
        });
        showModal({ kind: "update" });
      }
      return;
    }
    if (updateCheckBusyRef.current) {
      if (!silent) showModal({ kind: "update" });
      return;
    }
    updateCheckBusyRef.current = true;
    if (!silent) {
      setUpdateState({ kind: "checking" });
      showModal({ kind: "update" });
    }
    try {
      await ensureInstallInfo();
      const found = await checkForUpdate(silent ? 10_000 : 15_000);
      if (found) {
        replacePendingUpdate(found);
        if (!silent) setDismissedUpdateVersion(found.version);
        setUpdateState({
          kind: "available",
          version: found.version,
          currentVersion: found.currentVersion,
          date: found.date,
          body: found.body,
        });
      } else {
        replacePendingUpdate(null);
        setUpdateState(silent ? { kind: "idle" } : { kind: "upToDate" });
      }
    } catch (error) {
      if (!silent) {
        setUpdateState({
          kind: "error",
          message: friendlyUpdateError(error, settingsRef.current.locale === "en-US"),
        });
      }
    } finally {
      updateCheckBusyRef.current = false;
    }
  }

  function openUpdateDialog() {
    const current = updateStateRef.current;
    if (current.kind === "available") setDismissedUpdateVersion(current.version);
    if (current.kind === "available" || current.kind === "downloading" || current.kind === "installing") {
      showModal({ kind: "update" });
      return;
    }
    void runUpdateCheck(false);
  }

  async function installPendingUpdate() {
    const update = pendingUpdateRef.current;
    const info = installInfoRef.current ?? await ensureInstallInfo().catch(() => null);
    if (!update || !info?.canSelfUpdate || closeState.current.closing || closeState.current.quitting) return;
    closeState.current.quitting = true;
    agent.interruptAll();
    settle();
    try {
      const approved = new Map<string, number>();
      for (const item of workspace.current.tabs) {
        if (!await protect(item.id)) {
          setModal({ kind: "update" });
          return;
        }
        const latest = tab(item.id);
        if (latest) approved.set(item.id, latest.revision);
      }
      const tabs = workspace.current.tabs;
      if (tabs.some((item) => approved.get(item.id) !== item.revision)) {
        tell(label("保存期间又收到更改，已中止安装更新。", "Changes were made while saving; update installation was cancelled."));
        setModal({ kind: "update" });
        return;
      }
      setModal({ kind: "update" });
      setUpdateState({ kind: "downloading", version: update.version, progress: INITIAL_DOWNLOAD_PROGRESS });
      await downloadUpdate(update, (progress) => {
        setUpdateState({ kind: "downloading", version: update.version, progress });
      });
      await finishSession(tabs);
      setUpdateState({ kind: "installing", version: update.version });
      await installUpdateAndRestart(update);
    } catch (error) {
      setUpdateState({
        kind: "error",
        message: friendlyUpdateError(error, settingsRef.current.locale === "en-US"),
      });
      setModal({ kind: "update" });
    } finally {
      closeState.current.quitting = false;
    }
  }

  function openReleaseLink(url?: string) {
    if (!runtime) {
      window.open(url ?? "https://github.com/Bytehaven-dev/PixelPen/releases/latest", "_blank", "noopener,noreferrer");
      return;
    }
    void bridge.openReleasesPage(url).catch(fail);
  }

  async function reloadTabFromDisk(targetTabId: string, path: string, review?: { version: string; revision: number }) {
    await enqueueFile(targetTabId, async () => {
      const current = tab(targetTabId);
      if (!current?.path || pathKey(current.path) !== pathKey(path)) return;
      const { doc: reloaded, diskVersion } = await bridge.openProjectFile(path);
      if (!review && diskVersion && diskVersion === current.diskVersion) return;
      if (targetTabId === workspace.current.activeTabId) settle();
      const latest = tab(targetTabId);
      if (!latest) return;
      if (latest.revision !== current.revision || (!review && (isTabDirty(latest) || latest.diskConflict))
        || (review && (review.version !== diskVersion || latest.revision !== review.revision))) {
        flagConflict(targetTabId, path);
        if (review) throw bridge.FILE_CHANGED;
        return;
      }
      if (!editDocument(() => reloaded, targetTabId, label("从磁盘重新加载", "Reload from disk"))) {
        throw new Error(label("无法应用磁盘版本。", "Failed to load the disk version."));
      }
      const after = tab(targetTabId);
      if (after) {
        agentReviews.current.delete(targetTabId);
        diffBaselineRef.current.delete(targetTabId);
        updateWorkspace((previous) => markSaved(previous, targetTabId, { revision: after.revision, path, diskVersion }));
        clearRecovery(targetTabId);
      }
      tell(label("已从磁盘重新加载 · ", "Reloaded from disk · ") + basename(path));
    });
  }

  const [agentReadOnly, setAgentReadOnly] = useState(false);
  const agentReadOnlyRef = useRef(false);

  function tryAgentDrawing() {
    if (agentReadOnlyRef.current) return;
    closeModal();
    const id = crypto.randomUUID();
    const name = label("星糖药水", "Starlight Potion");
    addDocument(freshDocument(name, 32, 32), null, false, id);
    void bridge.agentDrawingDemo(id, name).catch(error => {
      if (!String(error).includes("CANCELLED")) fail(error);
    });
  }

  function commitAgentDrawing(snapshot: DocTab, nextDoc: PixelDocument, name: string) {
    const beforeDoc = currentDoc(snapshot);
    const ok = editDocument(() => nextDoc, snapshot.id, name, after => {
      const initialId = beforeDoc.frames[snapshot.activeFrame].id;
      agentReviews.current.set(snapshot.id, { before: beforeDoc, after, name, initialId });
      diffBaselineRef.current.set(snapshot.id, {
        width: beforeDoc.width,
        height: beforeDoc.height,
        frameId: initialId,
        pixels: compositeFrame(beforeDoc, snapshot.activeFrame, { forExport: true }),
        label: label("AI 修改前", "Before AI edit"),
      });
    });
    if (!ok) throw new Error("EDIT_REJECTED: The editor could not apply this operation.");
    const revision = tab(snapshot.id)!.revision;
    if (revision !== snapshot.revision) {
      if (workspace.current.activeTabId === snapshot.id) {
        tell(label("Agent 作画完成，可按 Ctrl+Z 撤销", "Agent finished drawing. Ctrl+Z to undo."));
      } else {
        agent.completed(snapshot.id);
      }
    }
    return revision;
  }

  function retainAgentDraft(job: StreamDrawing) {
    if (!job.info.opCount) return;
    const item = tab(job.target.id);
    const draft = { docId: job.recoveryId, name: job.strokes.preview.name,
      sourcePath: item?.path ?? undefined, modifiedAtMs: Date.now() };
    setRecoverySnapshots(old => [draft, ...old.filter(row => row.docId !== draft.docId)]);
    tell(label("作画中断，已保留 Agent 草稿，可在「工程还原点」中恢复。",
      "Drawing interrupted. Recover the Agent draft in Restore points."));
  }

  // Runs within the same per-tab file queue as every step. Do not queue another
  // save here or trigger export profiles, native dialogs or focus changes.
  async function finishAgentStream(snapshot: DocTab, job: StreamDrawing, idle = false) {
    const { id, path, diskVersion } = snapshot;
    const writeProject = canSaveAgentProject(snapshot, idle);
    const revision = commitAgentDrawing(snapshot, job.strokes.preview, job.info.label);
    job.retire();
    const committed = tab(id)!;
    let autosave: StreamSave = { kind: "none" };
    if (revision !== snapshot.revision) {
      let problem: string | undefined;
      if (writeProject && path && diskVersion) {
        const point = committed.history.point;
        try {
          const version = await bridge.saveProject(path, currentDoc(committed), diskVersion);
          void bridge.markSelfSavedPath(path).catch(() => {});
          updateWorkspace(state => markSaved(state, id, { revision, point, path, diskVersion: version }));
          const latest = tab(id);
          if (latest && !isTabDirty(latest)) clearRecovery(id);
          autosave = { kind: "project" };
        } catch (error) {
          if (error === bridge.FILE_CHANGED) flagConflict(id, path);
          problem = errorMessage(error);
        }
      }
      if (autosave.kind !== "project") {
        // Never remove the last durable copy before the handoff succeeds.
        try {
          if (tab(id)?.revision !== revision) throw new Error(label("保存时工程已变化", "Project changed while saving"));
          await saveTabRecovery(committed);
          patchTab(id, item => item.revision === revision ? { ...item, agentRecoveryRevision: revision } : item);
          autosave = { kind: "recovery", recoveryId: id, error: problem };
        } catch (error) {
          retainAgentDraft(job);
          autosave = { kind: "draft", recoveryId: job.recoveryId, error: errorMessage(error) };
        }
      }
      if (autosave.error) {
        tell(label("工程未写入，已保留恢复副本 · ", "Project not saved. Recovery copy retained · ") + autosave.error, true);
      } else if (workspace.current.activeTabId === id) {
        tell(idle ? label("作画已暂停，已保留进度，可撤销", "Idle drawing kept. You can undo it.")
          : autosave.kind === "project" ? label("Agent 作画已保存，可按 Ctrl+Z 撤销", "Drawing saved. Ctrl+Z to undo.")
            : label("已保存恢复副本，按 Ctrl+S 保存工程", "Recovery copy saved. Ctrl+S to save the project."));
      }
    }
    if (job.info.opCount && autosave.kind !== "draft") {
      await bridge.clearRecoverySnapshot(job.recoveryId).catch(fail);
    }
    return { revision, autosave };
  }

  function keepAgentStream(id: string, streamId: string, idle?: StreamDrawing) {
    void enqueueFile(id, async () => {
      const item = tab(id);
      const current = agent.current(id);
      if (!item || (idle && current !== idle) || agentReadOnlyRef.current || closeState.current.quitting || closeState.current.closing === id) return;
      const job = validateStream(current, streamId, item);
      if (idle && !job.info.opCount) { job.retire(); return; }
      await finishAgentStream(item, job, !!idle);
    }).catch(fail);
  }

  async function handleAgentOpRequest(payload: bridge.AgentRequest) {
    const { requestId, path, tabId, expectedRevision, readOnly, step, streamId } = payload;
    // Resolve exactly once, before queuing. Focus and pin changes apply only to future requests.
    const target = resolveAgentTarget(workspace.current.tabs, workspace.current.activeTabId, agent.assigned, payload, pathKey);
    const matchesPath = (item: DocTab) => !path || (item.path && pathKey(item.path) === pathKey(path));
    const checkWrite = (id: string) => {
      if (readOnly) return;
      if (agentReadOnlyRef.current) throw new Error("READ_ONLY: Live editing is disabled in the Agent hub.");
      if (id === workspace.current.activeTabId) {
        if (floatRef.current) throw new Error("BUSY: Finish the floating selection before applying edits.");
        view.current?.settle();
      }
    };
    const checkedTab = (id: string, revision?: number | null) => {
      if (closeState.current.closing === id || closeState.current.quitting) throw new Error("BUSY: Closing project.");
      if (Date.now() >= payload.expiresAtMs - 250) throw new Error("EXPIRED: Refresh with live_inspect before retrying.");
      const item = tab(id);
      if (!item || !matchesPath(item)) throw new Error("TARGET_MISMATCH: Verify the tabId and path in live_status.");
      if (revision != null && item.revision !== revision) {
        throw new Error('REVISION_CONFLICT: Expected ' + revision + ', got ' + item.revision + '. Refresh with live_inspect.');
      }
      return item;
    };
    try {
      if (!target) throw new Error(tabId && path ? "TARGET_MISMATCH: Verify the tabId and path in live_status."
        : "TAB_NOT_FOUND: Check live_status for open documents.");
      await enqueueFile(target.id, async () => {
        checkedTab(target.id, expectedRevision);
        checkWrite(target.id);
        const snapshot = checkedTab(target.id, expectedRevision);
        const currentJob = agent.current(snapshot.id);
        const previous = streamId ? validateStream(currentJob, streamId, snapshot, step?.seq) : undefined;
        if (!readOnly && currentJob && !previous) throw new Error("BUSY: This tab is already drawing.");
        const beforeDoc = previous?.strokes.preview ?? currentDoc(snapshot);
        if (!readOnly && snapshot.id === workspace.current.activeTabId) setPlaying(false);
        const checkSnapshot = () => {
          checkWrite(snapshot.id);
          const current = checkedTab(snapshot.id, snapshot.revision);
          if (current.activeFrame !== snapshot.activeFrame || current.activeLayer !== snapshot.activeLayer) {
            throw new Error("TARGET_CHANGED: Frame or layer changed. Refresh with live_inspect.");
          }
        };
        if (step) {
          const { action, count } = step;
          const closing = action === "cancel" || action === "finish" || action === "interrupt";
          let revision = snapshot.revision;
          let autosave: StreamSave = { kind: "none" };
          let job = previous;
          if (closing) {
            if (!job) throw new Error("CANCELLED: No matching stream.");
            if (action === "finish") {
              ({ revision, autosave } = await finishAgentStream(snapshot, job));
            } else if (action === "interrupt") {
              job.interrupt();
              if (job.info.opCount) autosave = { kind: "draft", recoveryId: job.recoveryId };
            } else {
              const error = await job.cancel();
              if (error) throw new Error("DRAFT_CLEAR_FAILED: " + error);
              autosave = { kind: "discarded" };
            }
          } else {
            const result = count ? await bridge.completeAgentOpRequest(payload, beforeDoc, snapshot, false) : null;
            if (count && !result) return; // The rasterizer has already replied with an error.
            checkSnapshot();
            const name = previous?.info.label ?? (payload.label?.trim() || label("Agent 实时作画", "Agent live drawing"));
            job = await agent.acceptStep(snapshot, name, previous, result?.candidate ?? beforeDoc, count, checkSnapshot, result?.strokes);
            if (count) autosave = { kind: "draft", recoveryId: job.recoveryId };
          }
          await bridge.confirmAgentStream(requestId, {
            action, streamId: job.streamId, tabId: snapshot.id, nextSeq: closing ? null : job.nextSeq,
            opCount: job.info.opCount, previousRevision: snapshot.revision, revision, changed: revision !== snapshot.revision, autosave,
          });
          return;
        }
        const result = await bridge.completeAgentOpRequest(payload, beforeDoc, snapshot, agent.speed !== "instant");
        if (!result) return;
        const { candidate: nextDoc, strokes } = result;
        checkSnapshot();
        const playback = await agent.play(snapshot.id, payload, beforeDoc, nextDoc, strokes);
        if (playback === "cancelled") {
          if (workspace.current.activeTabId === snapshot.id) tell(label("已取消本次 Agent 作画", "Agent drawing cancelled"));
          throw new Error("CANCELLED: Drawing cancelled. No changes applied. Do not retry.");
        }
        checkSnapshot();
        const revision = commitAgentDrawing(snapshot, nextDoc, payload.label || label("AI Agent 编辑", "AI Agent edit"));
        await bridge.confirmAgentOpRequest(requestId, revision, playback);
      });
    } catch (error) {
      void bridge.rejectAgentOpRequest(requestId, errorMessage(error)).catch(() => {});
    }
  }

  function handleExternalFileChange(payload: { path: string; modifiedMs: number }) {
    const match = workspace.current.tabs.find((item) => item.path && pathKey(item.path) === pathKey(payload.path));
    if (!match) return;
    if (isTabDirty(match) || match.diskConflict || agent.current(match.id)) flagConflict(match.id, payload.path);
    else void reloadTabFromDisk(match.id, payload.path).catch((error) => {
      flagConflict(match.id, payload.path);
      fail(error);
    });
  }

  const lifecycle = useRef({
    requestQuit,
    openFile,
    recoveryTick,
    runUpdateCheck,
    handleAgentOpRequest,
    handleExternalFileChange,
  });
  lifecycle.current = {
    requestQuit,
    openFile,
    recoveryTick,
    runUpdateCheck,
    handleAgentOpRequest,
    handleExternalFileChange,
  };
  useEffect(() => {
    let stopped = false;
    function useStartupSettings(next: Settings) {
      if (stopped) return;
      next = { ...next, recentFiles: normalizeRecentFiles(next.recentFiles), lastTool: resolveTool(next.lastTool) };
      publishSettings(next);
      setTool(resolveTool(next.lastTool));
      if (runtime && next.autoCheckUpdates && !startupUpdateScheduledRef.current) {
        startupUpdateScheduledRef.current = true;
        startupUpdateTimerRef.current = window.setTimeout(() => {
          startupUpdateTimerRef.current = null;
          if (!stopped) void lifecycle.current.runUpdateCheck(true);
        }, 4000);
      }
    }
    if (!runtime) {
      try {
        const saved = localStorage.getItem("pixelpen.settings");
        if (saved) {
          const prefs = JSON.parse(saved) as Partial<Settings>;
          if (prefs.locale === "en-US" || prefs.locale === "zh-CN") {
            useStartupSettings({
              ...defaultSettings(),
              ...prefs,
              controlBarPosition: resolveControlBarPosition(prefs.controlBarPosition),
              rightClickAction: resolveRightClickAction(prefs.rightClickAction),
              onboardingCompleted: Boolean(prefs.onboardingCompleted),
            });
          }
        }
      } catch (error) { fail(error); }
      setSettingsLoaded(true);
      return;
    }
    settingsReady.current = bridge.loadSettings()
      .then(useStartupSettings)
      .catch((error) => { if (!stopped) fail(error); })
      .finally(() => { if (!stopped) setSettingsLoaded(true); });
    const win = getCurrentWindow();
    const syncWindowState = () => {
      void Promise.all([win.isMaximized(), win.isFullscreen(), win.isFocused()])
        .then(([maximized, fullscreen, focused]) => {
          if (stopped) return;
          setWindowMaximized(maximized);
          setWindowFullscreen(fullscreen);
          setWindowFocused(focused);
        })
        .catch(() => {});
    };
    syncWindowState();
    const focusChanged = win.onFocusChanged(({ payload }) => {
      if (!stopped) setWindowFocused(Boolean(payload));
    });
    const resized = win.onResized(() => {
      if (!stopped) syncWindowState();
    });
    const close = win.onCloseRequested((event) => {
      event.preventDefault();
      lifecycle.current.requestQuit();
    });
    const drop = getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type !== "drop" || nativeDialogRef.current || document.querySelector("dialog[open]")) return;
      for (const path of event.payload.paths.filter((name) => OPEN_EXTENSIONS.includes(name.split(".").at(-1)?.toLowerCase() ?? ""))) {
        void lifecycle.current.openFile(path).catch(fail);
      }
    });
    const agentOpSub = win.listen<bridge.AgentRequest>("pixelpen://agent-op-request", ({ payload }) => {
      if (!stopped && payload?.requestId) void lifecycle.current.handleAgentOpRequest(payload);
    });
    const externalChangeSub = win.listen<{ path: string; modifiedMs: number }>(
      "pixelpen://external-file-changed",
      ({ payload }) => {
        if (!stopped && payload?.path) lifecycle.current.handleExternalFileChange(payload);
      },
    );
    void focusChanged.catch(() => {});
    void resized.catch(() => {});
    void close.catch(fail);
    void drop.catch(fail);
    void agentOpSub.catch(() => {});
    void externalChangeSub.catch(() => {});
    void bridge.launchPath().then(async (path) => {
      if (stopped || !path) return;
      await lifecycle.current.openFile(path);
    }).catch((error) => { if (!stopped) fail(error); });
    let scan = 0;
    const paint = requestAnimationFrame(() => {
      scan = requestAnimationFrame(() => {
        void bridge.listRecoverySnapshots().then((snapshots) => {
          if (stopped) return;
          const items = recoveryItems(snapshots.filter(row => !workspace.current.tabs.some(item => {
            const job = agent.current(item.id);
            return job?.kind === "stream" && job.recoveryId === row.docId;
          })), lastSession);
          if (!items.length) return;
          setRecoverySnapshots(items);
          setModal((current) => current ?? { kind: "recovery" });
        }).catch((error) => { if (!stopped) fail(error); })
          .finally(() => { if (!stopped) setRecoveryReady(true); });
      });
    });
    return () => {
      stopped = true;
      cancelAnimationFrame(paint);
      cancelAnimationFrame(scan);
      if (startupUpdateTimerRef.current !== null) {
        clearTimeout(startupUpdateTimerRef.current);
        startupUpdateTimerRef.current = null;
      }
      replacePendingUpdate(null);
      void focusChanged.then((unsubscribe) => unsubscribe()).catch(() => {});
      void resized.then((unsubscribe) => unsubscribe()).catch(() => {});
      void close.then((unsubscribe) => unsubscribe()).catch(() => {});
      void drop.then((unsubscribe) => unsubscribe()).catch(() => {});
      void agentOpSub.then((unsubscribe) => unsubscribe()).catch(() => {});
      void externalChangeSub.then((unsubscribe) => unsubscribe()).catch(() => {});
    };
  }, []);

  const publishedSession = useRef("");
  const watchedPaths = useRef("");
  useEffect(() => {
    if (!runtime) return;
    const summaries: bridge.LiveTabSummary[] = state.tabs.map((item) => ({
      id: item.id,
      name: item.doc.name,
      tabTitle: tabTitle(item),
      path: item.path,
      width: item.doc.width,
      height: item.doc.height,
      frameCount: item.doc.frames.length,
      layerCount: item.doc.layers.length,
      activeFrame: item.activeFrame,
      activeLayer: item.activeLayer,
      dirty: isTabDirty(item),
      revision: item.revision,
      activeLayerId: item.doc.layers[item.activeLayer]?.id ?? "",
      drawing: agent.drawings.get(item.id)?.info,
    }));
    const summaryKey = JSON.stringify([state.activeTabId, agent.assigned, summaries, agentReadOnly]);
    if (summaryKey !== publishedSession.current) {
      publishedSession.current = summaryKey;
      void bridge.updateLiveSessionState(state.activeTabId, agent.assigned, summaries, agentReadOnly).catch(() => { publishedSession.current = ""; });
    }
    const openPaths = state.tabs.map((item) => item.path).filter((p): p is string => Boolean(p)).sort();
    const pathsKey = JSON.stringify(openPaths);
    if (pathsKey !== watchedPaths.current) {
      watchedPaths.current = pathsKey;
      void bridge.watchOpenPaths(openPaths).catch(() => { watchedPaths.current = ""; });
    }
  }, [state, agentReadOnly, agent.assigned, agent.drawings]);

  useEffect(() => {
    if (!runtime || !settingsLoaded || !recoveryReady) return;
    const timer = window.setTimeout(() => {
      if (!closeState.current.quitting) rememberSession();
    }, 350);
    return () => clearTimeout(timer);
  }, [state, settingsLoaded, recoveryReady, settings.recoveryIntervalSec, recoverySnapshots]);

  useEffect(() => {
    if (!runtime || !settings.recoveryIntervalSec) return;
    const timer = window.setInterval(() => { if (!closeState.current.quitting) lifecycle.current.recoveryTick(); },
      Math.min(2_147_483_647, settings.recoveryIntervalSec * 1000));
    return () => clearInterval(timer);
  }, [settings.recoveryIntervalSec]);

  useLayoutEffect(() => { performance.mark("pixelpen:editor-mounted"); }, []);
  useEffect(() => {
    if (!splashDone || !settingsLoaded || !recoveryReady || autoTourCheckedRef.current) return;
    autoTourCheckedRef.current = true;
    if (!settingsRef.current.onboardingCompleted && !modal && !recoverySnapshots.length) {
      setFocus(false);
      setTourOpen(true);
    }
  }, [splashDone, settingsLoaded, recoveryReady, modal, recoverySnapshots.length]);

  function openTour() {
    setMenu(null);
    setPaletteOpen(false);
    setHistoryAnchor(null);
    setFocus(false);
    setTourOpen(true);
  }

  function finishTour() {
    setTourOpen(false);
    if (!settingsRef.current.onboardingCompleted) {
      changeSettings({ ...settingsRef.current, onboardingCompleted: true });
    }
  }
  useEffect(() => {
    let second = 0;
    const first = requestAnimationFrame(() => {
      performance.mark("pixelpen:drawing-ready");
      second = requestAnimationFrame(() => setPaintReady(true));
    });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, []);

  useEffect(() => {
    const host = timelineHost.current;
    if (!audioRequested || !host || focus) return;
    function openAudio() {
      const button = host!.querySelector<HTMLButtonElement>('button[data-audio-toggle="true"]');
      if (!button) return false;
      if (button.getAttribute("aria-pressed") !== "true") button.click();
      button.focus({ preventScroll: true });
      setAudioRequested(false);
      return true;
    }
    if (openAudio()) return;
    const observer = new MutationObserver(() => { if (openAudio()) observer.disconnect(); });
    observer.observe(host, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [audioRequested, focus, tabId]);

  const dirty = active && isTabDirty(active);
  const draftSaved = !!savedStrokes || (dirty && active.agentRecoveryRevision === active.revision);
  const windowTitle = formatWindowTitle(title, Boolean(active));
  useEffect(() => {
    if (runtime) void getCurrentWindow().setTitle(windowTitle).catch(fail);
  }, [windowTitle]);

  const [droppedFrames, setDroppedFrames] = useState(0);
  const playStep = useRef(0);
  const previewRate = useRef(1);
  useLayoutEffect(() => { previewRate.current = editor?.previewRate ?? 1; }, [editor?.previewRate]);
  const previewLoop = useMemo(() => resolvePreviewLoop(doc?.frames ?? [], editor?.previewLoop),
    [doc?.frames, editor?.previewLoop]);
  const playPlan = useMemo(() => {
    if (!doc || !playing) return;
    const selected = doc.tags.find(({ id }) => id === editor?.timelineTag);
    return createPlaybackPlan(doc.frames, previewLoop ?? selected);
  }, [playing, doc?.frames, doc?.tags, editor?.timelineTag, previewLoop]);
  useEffect(() => {
    setDroppedFrames(0);
    if (!playPlan) return;
    return startPlayback(playPlan, {
      rate: () => previewRate.current,
      onDrop: count => setDroppedFrames(total => total + count),
      onFrame: (index, step) => { playStep.current = step; changeCell(index, undefined, tabId, false); },
      onFinish: () => setPlaying(false),
    });
  }, [playPlan, tabId]);

  const referenceCache = useRef(new Map<string, Promise<RgbaImage>>());
  const [loadedReferences, setLoadedReferences] = useState<{ paths: string; images: ReadonlyMap<string, RgbaImage> }>();
  const referenced = useMemo(() => [...new Set(doc?.layers.flatMap(({ refImage }) => refImage ? [refImage.path] : []) ?? [])], [doc?.layers]);
  const refKey = useMemo(() => JSON.stringify([active?.path, referenced]), [active?.path, referenced]);
  useEffect(() => {
    if (!referenced.length) {
      referenceCache.current.clear();
      setLoadedReferences(undefined);
      return;
    }
    const previous = referenceCache.current;
    const current = new Map<string, Promise<RgbaImage>>();
    referenceCache.current = current;
    let disposed = false;
    const read = referenced.map(async (path) => {
      const relative = !/^(?:[a-z]:[\\/]|[\\/]|data:)/i.test(path);
      const resolved = relative && active?.path ? active.path.slice(0, -basename(active.path).length) + path : path;
      const requested = previous.get(resolved) ?? imageReference(resolved);
      current.set(resolved, requested);
      try { return [path, await requested] as const; }
      catch { current.delete(resolved); return null; }
    });
    void Promise.all(read).then((entries) => {
      if (disposed) return;
      setLoadedReferences({ paths: refKey, images: new Map(entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)) });
      if (entries.some((entry) => entry === null)) tell(label("部分参考图无法读取，可从图层面板重新导入。", "Some reference images could not be loaded. Re-import them in the Layers panel."), true);
    });
    return () => { disposed = true; };
  }, [refKey]);
  const refImages = loadedReferences?.paths === refKey ? loadedReferences.images : undefined;

  function importReference(file: File) {
    const id = tabId;
    void decodeLocalImage(file, 512).then(({ canvas, width, height }) => {
      const data = canvas.toDataURL("image/png");
      if (!tab(id)) return;
      editDocument((doc) => {
        const scale = Math.min(1, doc.width / width, doc.height / height);
        return addReferenceLayer(doc, { path: data, x: 0, y: 0, scale, opacity: 40 }, file.name.slice(0, 128));
      }, id);
    }).catch(fail);
  }

  const rawDoc = active?.doc;
  const floatDraft = useMemo(() => doc && floating ? previewFloating(floating.target.pixels, doc.width, doc.height, floating.image,
    { cut: floating.cut }) : undefined, [floating?.target, floating?.image, floating?.cut, doc?.width, doc?.height]);
  const visual: StrokeDraft | null = draft ?? (floating && floatDraft ? { target: floating.target, pixels: floatDraft } : null);
  const hasFrameCels = Boolean(rawDoc && Object.keys(rawDoc.frames[frame].cels).length);
  const shouldPrepareStroke = hasFrameCels || visual !== null;
  const strokeLayer = target?.layerId;
  const framePool = useMemo(() => createFramePool(), [tabId]);
  const cacheLayer = strokeLayer ?? rawDoc?.layers.find(l => l.kind === "raster")?.id;
  const frameCache = useMemo(() => rawDoc && cacheLayer != null && rawDoc.frames.length > 1
    ? createFrameCache({ doc: rawDoc, layer: cacheLayer, variant }, framePool) : null,
  [rawDoc, cacheLayer, variant, framePool]);
  useEffect(() => () => frameCache?.dispose(), [frameCache]);
  useEffect(() => {
    if (!frameCache) return;
    // Avoid spinning up a worker for each stroke during a burst of editing.
    const timer = window.setTimeout(() => {
      const ahead = playPlan && playPlan.steps[playStep.current]?.frameIndex === frame
        ? nextPlaybackFrames(playPlan, playStep.current) : undefined;
      frameCache.prefetch(frame, ahead);
    }, playing || frameCache.started ? 0 : 120);
    return () => clearTimeout(timer);
  }, [frameCache, frame, playing, playPlan]);
  const preparedStroke = useMemo<FrameStroke | null>(() => {
    if (!rawDoc || strokeLayer == null || !shouldPrepareStroke) return null;
    const committed = committedStroke.current;
    if (committed?.doc === rawDoc && committed.frame === frame && committed.layerId === strokeLayer
      && committed.variant === variant && committed.refs === refImages) return committed;
    return { doc: rawDoc, frame, layerId: strokeLayer, variant, refs: refImages,
      diffuse: prepareStrokeComposite(rawDoc, frame, strokeLayer, { variantId: variant, forExport: true }, frameCache?.get(frame)),
      visual: refImages?.size ? prepareStrokeComposite(rawDoc, frame, strokeLayer, { variantId: variant, referenceImages: refImages }) : undefined };
  }, [rawDoc, frame, strokeLayer, variant, refImages, shouldPrepareStroke, frameCache]);
  const basePixels = useMemo(() => preparedStroke?.diffuse.base.pixels ?? (rawDoc && hasFrameCels
    ? frameCache?.pixels(frame) ?? compositeFrame(rawDoc, frame, { variantId: variant, forExport: true }) : blank),
  [preparedStroke, rawDoc, frame, variant, blank, hasFrameCels, frameCache]);
  const baseVisual = useMemo(() => preparedStroke?.visual?.base.pixels ?? (rawDoc && refImages?.size
    ? compositeFrame(rawDoc, frame, { variantId: variant, referenceImages: refImages }) : basePixels),
  [preparedStroke, rawDoc, frame, variant, refImages, basePixels]);
  const thumbnailSource = useMemo(() => rawDoc && hasFrameCels
    ? frameThumbnailSource(rawDoc, frame, variant, basePixels) : undefined,
  [rawDoc, frame, variant, hasFrameCels, basePixels]);
  const rendered = useMemo<{ pixels: Pixels; diffuse: Pixels; preview?: StrokePreview; patch?: ArtworkPatch }>(() => {
    if (!rawDoc) return { pixels: blank, diffuse: blank };
    const frameId = rawDoc.frames[frame].id;
    const overlay = visual && visual.target.layerId !== null && visual.target.frameId === frameId ? visual : null;
    if (!documentDraft && !opacityDraft && !referenceDraft) {
      if (!overlay) return { pixels: baseVisual, diffuse: basePixels, patch: preparedStroke?.patch };
      if (preparedStroke && overlay.target.layerId === preparedStroke.layerId) {
        const previous = precedingPreview.current?.cache === preparedStroke && precedingPreview.current.target === overlay.target
          ? precedingPreview.current : null;
        const source = previous?.diffuse.source ?? overlay.target.pixels;
        const dirty = overlay.previous === source ? overlay.dirty : undefined;
        const diffuse = preparedStroke.diffuse.render(overlay.pixels, previous?.diffuse, dirty);
        const withRefs = preparedStroke.visual?.render(overlay.pixels, previous?.visual, dirty);
        return { pixels: (withRefs ?? diffuse).pixels, diffuse: diffuse.pixels,
          preview: { cache: preparedStroke, target: overlay.target, diffuse, visual: withRefs },
          patch: { previous: (previous?.visual ?? previous?.diffuse)?.pixels ?? baseVisual, regions: (withRefs ?? diffuse).regions } };
      }
    }
    let renderingDoc = documentDraft ?? rawDoc;
    if (opacityDraft) renderingDoc = { ...renderingDoc, layers: rawDoc.layers.map((layer) => layer.id === opacityDraft.id
      ? { ...layer, opacity: opacityDraft.opacity } : layer) };
    if (overlay?.target.celId) {
      const celStore = new Map(rawDoc.celStore);
      celStore.set(overlay.target.celId, overlay.pixels);
      renderingDoc = { ...renderingDoc, celStore };
    }
    const staged = overlay && !overlay.target.celId ? { layerId: overlay.target.layerId!, pixels: overlay.pixels, frameIndex: frame } : undefined;
    const options = { variantId: variant, draft: staged };
    const diffuse = overlay || documentDraft || opacityDraft ? compositeFrame(renderingDoc, frame, { ...options, forExport: true }) : basePixels;
    const withReferenceDraft = referenceDraft && refImages?.size
      ? updateReferenceLayer(renderingDoc, referenceDraft.id, { x: referenceDraft.x, y: referenceDraft.y }) : renderingDoc;
    const pixels = refImages?.size ? compositeFrame(withReferenceDraft, frame, { ...options, referenceImages: refImages }) : diffuse;
    return { pixels, diffuse };
  }, [rawDoc, frame, variant, blank, visual?.target, visual?.pixels, visual?.dirty, visual?.previous, documentDraft, opacityDraft,
    referenceDraft, refImages, basePixels, baseVisual, preparedStroke]);
  useLayoutEffect(() => {
    precedingPreview.current = rendered.preview ?? null;
    if (committedStroke.current?.doc === rawDoc) committedStroke.current = null;
  }, [rawDoc, rendered]);

  const materialFrame = useMemo(() => {
    if (!rawDoc) return null;
    const result = readMaterialFrame(rawDoc, frame, rendered.diffuse);
    return visual?.target.channel && visual.target.frameId === rawDoc.frames[frame].id
      ? { ...result, [visual.target.channel]: visual.pixels } : result;
  }, [rawDoc, frame, rendered.diffuse, visual?.target, visual?.pixels]);
  const lightingScene = editor?.pbr && (editor.pbr.previewLighting || (active?.splitView.enabled && active.splitView.lightingPreview))
    ? editor.pbr.scene : undefined;
  const lit = usePbrPixels(materialFrame, doc?.width ?? 1, doc?.height ?? 1, lightingScene);
  const material = target?.channel ? materialFrame?.[target.channel] ?? null : null;
  const materialColor = target?.channel && editor?.pbr ? getPbrBrushColor(editor.pbr) : null;
  const motionTarget = editor?.motion.target;
  const motionTag = doc?.tags.find(({ id }) => id === editor?.timelineTag);
  const motionNodes = useMemo(() => doc && motionTarget
    ? getMotionPath(doc, motionTarget, frame, editor?.motion.radius, motionTag) : [],
  [doc, motionTarget, frame, editor?.motion.radius, motionTag]);
  const frameTimes = useMemo(() => getFrameStartTimes(doc?.frames ?? []), [doc?.frames]);
  const frameDiffData = useMemo(() => {
    if (!editor?.frameDiff || !rawDoc || rawDoc.frames.length < 2 || playing) return null;
    const prevIndex = (frame - 1 + rawDoc.frames.length) % rawDoc.frames.length;
    const prevPixels = frameCache?.pixels(prevIndex) ?? compositeFrame(rawDoc, prevIndex, { variantId: variant, forExport: true });
    return computeFrameDiff(rendered.diffuse, prevPixels, rawDoc.width, rawDoc.height);
  }, [editor?.frameDiff, rawDoc, frame, variant, playing, rendered.diffuse, frameCache]);
  const displayPixels = useMemo(() => {
    if (rendered.pixels === blank) return null;
    if (!recolorPreview) return rendered.pixels;
    return recolorPixelsPreview(rendered.pixels, recolorPreview.sourceHex, recolorPreview.targetHex);
  }, [rendered.pixels, blank, recolorPreview]);

  function clipboardImage(mask: SelectionMask): ClipboardSource | null {
    if (!doc || !target) return null;
    const selected = mask ?? rectangleSelection(fullCanvas(doc), doc.width, doc.height);
    const image = extractFloating(target.pixels, doc.width, doc.height, selected);
    return image ? { image, selected } : null;
  }

  const internalClipboard = useRef<{ width: number; height: number; pixels: Pixels } | null>(null);
  function removeClipboardSource(source: ClipboardSource, paint: PaintTarget, float: FloatingEdit | null, id: string) {
    const item = tab(id);
    if (!item || paint.alphaLock || (float && floatRef.current !== float)) return;
    if (float) setFloat(null);
    if (!source.selected) return;
    const { width, height } = item.doc;
    if (paint.pixels.length !== width * height * 4) return;
    const outside = translateFloating(source.image, width - source.image.bounds.x, 0);
    const next = commitFloating(paint.pixels, width, height, outside, { cut: source.selected });
    commitPaint(paint, next.pixels, id);
  }

  function copy(cut: boolean) {
    const current = floatRef.current, id = tabId;
    const source = current ? { image: current.image, selected: current.cut } : clipboardImage(selection);
    const paint = current?.target ?? target;
    if (!doc || !source || !paint || (cut && paint.alphaLock)) return;
    const { image } = source;
    const { w: width, h: height } = image.bounds;
    internalClipboard.current = { pixels: image.pixels, width, height };
    void (async () => {
      if (runtime) await writePixels(image.pixels, width, height);
      if (cut) removeClipboardSource(source, paint, current, id);
      tell(cut ? label("已剪切像素", "Cut pixels") : label("已复制像素", "Copied pixels"));
    })().catch(fail);
  }

  function clearPixels() {
    const current = floatRef.current;
    const paint = current?.target ?? target;
    const source = current ? { image: current.image, selected: current.cut } : clipboardImage(selection);
    if (source && paint) removeClipboardSource(source, paint, current, tabId);
  }

  function paste() {
    dropFloat();
    const expected = tabId;
    void (async () => {
      let data = internalClipboard.current;
      if (runtime) {
        try { data = await readPixels(); } catch (error) { if (!data) throw error; }
      }
      const latest = tab(expected);
      if (!data || !latest || workspace.current.activeTabId !== expected) return;
      const doc = currentDoc(latest);
      const channel = editor.pbr?.channel;
      const material = channel && channel !== "diffuse" && materialChannelEnabled(doc, channel) ? channel : undefined;
      const layer = doc.layers[latest.activeLayer];
      if (!material && (layer.kind !== "raster" || layer.alphaLock || isLayerEffectivelyLocked(doc.layers, latest.activeLayer))) {
        tell(label("请选择可编辑的光栅图层。", "Select an editable raster layer."));
        return;
      }
      if (data.width > MAX_SIDE || data.height > MAX_SIDE) throw new Error(label("剪贴板图像超过 1024 × 1024 像素。", "Clipboard image exceeds 1024 × 1024 pixels."));
      const frameId = doc.frames[latest.activeFrame].id, layerId = material ? null : layer.id;
      const { id, buffer } = pixelsForFrame(doc, frameId, layerId, material);
      const box = latest.selection?.bounds;
      const origin = box?.w ? { x: box.x, y: box.y } : {
        x: Math.floor((doc.width - data.width) / 2), y: Math.floor((doc.height - data.height) / 2) };
      const image = createFloatingSelection(data.pixels, data.width, data.height, origin);
      setPlaying(false);
      setFloat({ image, target: { frameId, layerId, celId: id, pixels: buffer ?? blankPixels(doc.width, doc.height),
        alphaLock: false, channel: material }, cut: null });
      view.current?.focus();
    })().catch(fail);
  }


  function changeMetadata(metadata: GameMetadata, title?: string) {
    editDocument((doc) => ({ ...doc, metadata }), tabId, title);
  }

  function selectAnnotationMode(annotation: AnnotationMode) {
    patchEditor({ annotation });
    if (annotation === "slice9") editDocument((doc) => {
      if (doc.metadata.slice9) return doc;
      const x = Math.floor(doc.width / 3), y = Math.floor(doc.height / 3);
      return { ...doc, metadata: setSlice9(doc.metadata, { l: x, r: x, t: y, b: y }) };
    });
  }

  function selectColor(color: string) {
    if (!doc) return;
    const pixels = target?.pixels ?? basePixels;
    const requested = parseColor(color);
    for (let i = 0; i < pixels.length; i += 4) {
      if (packRgba(pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]) !== requested) continue;
      setSelection(wandSelection(pixels, doc.width, doc.height, { x: i / 4 % doc.width, y: Math.floor(i / 4 / doc.width) }, { contiguous: false }));
      pickTool("select");
      return;
    }
    tell(label("当前画布没有这个颜色", "Color not found on current canvas"));
  }

  function paintColor(index: number, color: string, remapOptions?: { remap: boolean; scope: "project" | "frame" }) {
    if (remapOptions && remapOptions.remap !== editor?.liveRecolor) {
      patchEditor({ liveRecolor: remapOptions.remap });
    }
    const doRemap = remapOptions ? remapOptions.remap : Boolean(editor?.liveRecolor);
    const scope = remapOptions?.scope === "frame"
      ? { kind: "frame" as const, frameIndex: frame }
      : { kind: "project" as const };
    editDocument((doc) => {
      const skin = doc.paletteVariants.find(({ id }) => id === variant);
      if (skin) {
        const colors = doc.palette.map((value, slot) => slot === index ? normalizedColor(color) : skin.colors[slot] ?? value);
        return upsertPaletteVariant(doc, { ...skin, colors });
      }
      if (!doRemap) return setPaletteColor(doc, index, color);
      const change = liveRecolor(doc, index, color, scope);
      return change ? applyCommand(doc, change, "after") : doc;
    }, tabId, doRemap ? label("调色板联动改色", "Live palette recolor") : undefined);
  }

  function appendLayer(group = false) {
    settle();
    editDocument((doc) => {
      const selected = doc.layers[doc.activeLayer];
      const placement = { parentId: selected.kind === "group" ? selected.id : selected.parentId };
      return group
        ? addGroup(doc, label("新建图层组", "New group"), placement)
        : addLayer(doc, label("新建图层", "New layer"), placement);
    });
  }

  function soloLayer(id: string) {
    if (!doc) return;
    try {
      const result = toggleSolo(doc, id, editor.solo);
      editDocument(() => result.doc);
      patchEditor({ solo: result.solo });
    } catch (error) { fail(error); }
  }

  function flipOrRotate(degrees: 90 | -90 | 180 | "x" | "y") {
    settle();
    editDocument((doc) => {
      const { width, height } = doc;
      const rotated = degrees === 90 || degrees === -90;
      const op: MetadataTransform = typeof degrees === "number" ? { kind: "rotate", degrees, width, height }
        : { kind: "flip", axis: degrees, width, height };
      const out = referencedCelIds(doc).map((id): [string, Pixels] => {
        const pixels = doc.celStore.get(id)!;
        const changed = typeof degrees === "number" ? rotateCanvas(pixels, width, height, degrees / 90)
          : flipCanvas(pixels, width, height, degrees === "x" ? "horizontal" : "vertical");
        return [id, changed.pixels];
      });
      return canvasDocument(doc, rotated ? height : width, rotated ? width : height, op, out);
    });
    setSelection(null);
  }

  function resize(width: number, height: number, anchor: Point) {
    editDocument((doc) => {
      if (width === doc.width && height === doc.height) return doc;
      const ids = referencedCelIds(doc);
      checkCanvasBudget(width, height, ids.length);
      const offset = { x: Math.trunc((width - doc.width) * anchor.x / 2), y: Math.trunc((height - doc.height) * anchor.y / 2) };
      return canvasDocument(doc, width, height, { kind: "reframe", width: doc.width, height: doc.height,
        newWidth: width, newHeight: height, offset }, ids.map((id) => [
        id, reframePixels(doc.celStore.get(id)!, doc.width, doc.height, width, height, offset),
      ]));
    });
  }

  function cropSelection() {
    if (!selection?.bounds.w) return;
    settle();
    const mask = tab()?.selection ?? selection;
    editDocument((doc) => {
      const ids = referencedCelIds(doc);
      return cropDocument(doc, ids, cropToSelection(ids.map((id) => doc.celStore.get(id)!), doc.width, doc.height, mask));
    });
  }

  function applyOperation(kind: OperationKind, values: OperationValues) {
    const { a, b, mode } = values;
    setModal(null);
    if (kind === "template") {
      try { addDocument(createAutoTileTemplate(mode === "blob47" ? "blob47" : "blob16", a).doc, null, true); }
      catch (error) { fail(error); }
      return;
    }
    if (kind === "slice") {
      void choose(() => open({ title: label("选择 PNG 图集", "Choose PNG sprite sheet"), filters: [{ name: "PNG", extensions: ["png"] }] }))
        .then(async (path) => {
          if (typeof path !== "string") return;
          const sliced = await bridge.importSpriteSheet(path, a, b);
          lastPath.current = path;
          addDocument(sliced, null, true);
          tell(label("已导入 " + sliced.frames.length + " 帧", "Imported " + sliced.frames.length + " frames"));
        }).catch(fail);
      return;
    }
    if (kind !== "trim" && kind !== "scale") {
      runFilter(kind, values);
      return;
    }
    editDocument((doc) => {
      const { width, height } = doc;
      if (kind === "trim") {
        const ids = referencedCelIds(doc);
        return cropDocument(doc, ids, autoTrim(ids.map((id) => doc.celStore.get(id)!), width, height, a));
      }
      const w = mode === "e2x" ? width * 2 : a, h = mode === "e2x" ? height * 2 : b;
      if (w === width && h === height) return doc;
      const ids = referencedCelIds(doc);
      checkCanvasBudget(w, h, ids.length);
      return canvasDocument(doc, w, h, { kind: "resize", width, height, newWidth: w, newHeight: h }, ids.map((id) => {
        const pixels = doc.celStore.get(id)!;
        return [id, (mode === "e2x" ? scaleCanvas2x(pixels, width, height) : scaleCanvasNearest(pixels, width, height, w, h)).pixels];
      }));
    });
  }

  function op(operation: OperationKind) { showModal({ kind: "operation", operation }); }

  function runFilter(kind: FilterKind, values?: OperationValues) {
    settle();
    const item = tab();
    if (!item) return;
    const input = currentDoc(item);
    const scope = values?.scope ?? "cel";
    const ids = [...rasterScope(input, scope)];
    if (!ids.length) return;
    const job: RasterJob = {
      kind, values, width: input.width, height: input.height, palette: input.palette,
      mask: scope === "cel" ? item.selection : null,
    };
    const images = ids.map(id => input.celStore.get(id)!);
    const apply = (output: Pixels[]) => {
      const celStore = new Map(input.celStore);
      ids.forEach((id, i) => celStore.set(id, output[i]));
      return editDocument(doc => ({ ...doc, celStore }), item.id);
    };
    if (input.width * input.height * ids.length < 65_536) {
      try { apply(images.map(pixels => applyRasterFilter(job, pixels))); } catch (error) { fail(error); }
      return;
    }
    tell(label("正在处理滤镜…", "Applying filter…"));
    void enqueueFile(item.id, async () => {
      const output = await runRasterJob(job, images);
      if (workspace.current.activeTabId === item.id) settle();
      if (tab(item.id)?.revision !== item.revision) {
        tell(label("滤镜处理期间工程已变化，已保留新编辑。", "Project changed while filtering. Kept the newer edits."));
        return;
      }
      if (apply(output)) tell(label("滤镜处理完成", "Filter applied"));
    }).catch(fail);
  }

  function toggleWrap() {
    editDocument((doc) => {
      const { wrapX, wrapY } = doc.tileConfig;
      return { ...doc, tileConfig: { ...doc.tileConfig, wrapX: !wrapX && !wrapY, wrapY: !wrapX && !wrapY } };
    });
  }
  function toggleTileGrid() {
    editDocument((doc) => ({ ...doc, tileConfig: { ...doc.tileConfig, showGrid: !doc.tileConfig.showGrid } }));
  }
  function toggleLight() {
    if (!doc || !editor) return;
    if (editor.pbr) patchEditor({ pbr: { ...editor.pbr, previewLighting: !editor.pbr.previewLighting } });
    else void openLighting(true).catch(fail);
  }

  async function openLighting(preview = false) {
    if (!doc || !editor) return;
    const id = tabId;
    const { createPbrLightingView } = await import("./components/TileLightPanel");
    setViews((previous) => {
      const view = previous[id];
      if (!view) return previous;
      const lighting = view.pbr ?? createPbrLightingView(doc.width, doc.height);
      return { ...previous, [id]: { ...view, inspector: preview ? view.inspector : "light",
        pbr: preview ? { ...lighting, previewLighting: true } : lighting } };
    });
  }

  function changeSplit(splitView: SplitView) {
    updateWorkspace((state) => setTabView(state, tabId, { splitView }));
    if (splitView.lightingPreview && !editor?.pbr && doc) {
      const { width, height } = doc;
      void import("./components/TileLightPanel").then(({ createPbrLightingView }) => {
        setViews((previous) => {
          const view = previous[tabId];
          if (!view || view.pbr) return previous;
          return { ...previous, [tabId]: { ...view, pbr: createPbrLightingView(width, height) } };
        });
      }).catch(fail);
    }
  }

  async function scanProject(root: string, message?: string) {
    const request = ++hubRequest.current;
    setHub((current) => ({ ...current, root, assets: current.root === root ? current.assets : [],
      query: current.root === root ? current.query : "", activity: "scanning", error: undefined, message }));
    try {
      const assets = await bridge.scanWorkspace(root);
      if (request === hubRequest.current) setHub((current) => ({ ...current, assets, activity: "idle" }));
    } catch (error) {
      if (request === hubRequest.current) setHub((current) => ({ ...current, error: errorMessage(error), activity: "idle" }));
    }
  }

  async function chooseDirectory(title: string) {
    if (!runtime) throw new Error(label("请在 PixelPen 桌面窗口选择目录。", "Choose the folder in the PixelPen desktop app."));
    const path = await choose(() => open({ directory: true, title, multiple: false }));
    return typeof path === "string" ? path : null;
  }

  async function chooseProject() {
    const root = await chooseDirectory(t("workspace.scan"));
    if (root) await scanProject(root);
  }

  async function syncProject(choices: bridge.SyncChoice[], changedOnly: boolean) {
    const root = hub.root;
    if (!root || !choices.length || hub.activity !== "idle") return;
    const dirty = new Set(workspace.current.tabs.filter(isTabDirty).map((t) => t.path && pathKey(t.path)));
    if (choices.some(({ path }) => dirty.has(pathKey(path)))) {
      setHub((current) => ({ ...current, error: label("工程有未保存更改，请保存后刷新列表。", "Save changes and refresh the list before syncing.") }));
      return;
    }
    const request = ++hubRequest.current;
    setHub((current) => ({ ...current, activity: "syncing", message: undefined, error: undefined }));
    try {
      const report = await bridge.batchSyncWorkspace(root, changedOnly, choices);
      if (request !== hubRequest.current) return;
      await scanProject(root);
      return report;
    } catch (error) {
      if (request === hubRequest.current) setHub((current) => ({ ...current, error: errorMessage(error), activity: "idle" }));
    }
  }

  function openMacro(action?: bridge.MacroDef) {
    if (!runtime) return;
    settle();
    setPlaying(false);
    setSpace(false);
    setMacro(action ?? macroLibrary.saved[0] ?? groups[1].actions[0]);
  }

  function storeActions(next: MacroLibrary) {
    try { localStorage.setItem(macroKey, JSON.stringify(next)); }
    catch { throw new Error(label("无法写入本机动作库，请检查存储空间。", "Unable to save the library. Check available storage.")); }
    setMacroLibrary(next);
  }

  async function saveMacroFile(definition: bridge.MacroDef) {
    const title = label("导出动作宏", "Export macro");
    const name = definition.name.replace(/\.pxmacro\.json$/i, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[.\s]+$/, "");
    const path = await choose(() => saveDialog({ title, defaultPath: (name || "PixelPen") + MACRO_FILE_SUFFIX,
      filters: [{ name: label("PixelPen 动作宏", "PixelPen macro"), extensions: ["json"] }] }));
    if (!path) return false;
    if (!path.toLowerCase().endsWith(MACRO_FILE_SUFFIX)) {
      throw new Error(label("请使用 .pxmacro.json 扩展名。", "Use the .pxmacro.json extension."));
    }
    await invoke("save_macro_file", { path, definition });
    return true;
  }

  function quickMacro(action: bridge.MacroDef) {
    // Exporting commands always open the editor for review before any files can change.
    if (writesFiles(action)) { openMacro(action); return; }
    settle();
    setPlaying(false);
    setSpace(false);
    void runCurrentMacro(action).then(() => tell(action.name + label(" · 已运行", " · Complete"))).catch(fail);
  }

  async function runCurrentMacro(definition: bridge.MacroDef, preview?: PixelDocument) {
    const item = tab();
    if (!item) throw new Error(label("请先打开工程。", "Open a project first."));
    await enqueueFile(item.id, async () => {
      const snapshot = tab(item.id);
      if (!snapshot) throw new Error(label("工程已关闭。", "The project was closed."));
      if (preview && (active?.id !== item.id || snapshot.revision !== active.revision)) {
        throw new Error(label("工程已修改，请重新预览。", "The project changed. Preview again."));
      }
      const next = preview && !writesFiles(definition) ? preview
        : await bridge.runMacro(currentDoc(snapshot), definition, snapshot.path ?? undefined);
      if (tab(item.id)?.revision !== snapshot.revision) {
        throw new Error(label("宏执行期间工程已修改。", "The project changed while the macro was running."));
      }
      if (previewAction(definition).steps.length && !editDocument(() => next, item.id, definition.name || label("动作宏", "Macro"))) {
        throw new Error(label("无法应用动作结果。", "Could not apply the action."));
      }
    });
  }

  async function runFolderMacro(root: string, definition: bridge.MacroDef) {
    const assets = (await bridge.scanWorkspace(root)).filter(({ kind }) => kind === PROJECT_EXTENSION);
    const modifies = previewAction(definition).steps.length > 0;
    const errors: string[] = [];
    let completed = 0;
    for (const { path } of assets) {
      try {
        const id = workspace.current.tabs.find((item) => item.path && pathKey(item.path) === pathKey(path))?.id;
        async function applyFile() {
          const loaded = id ? tab(id) : undefined;
          if (loaded && isTabDirty(loaded)) throw new Error(label("工程有未保存更改", "Project has unsaved changes"));
          const { doc, diskVersion: sourceVersion } = await bridge.openProjectFile(path);
          if (loaded && (loaded.diskConflict || loaded.diskVersion !== sourceVersion)) {
            flagConflict(loaded.id, path);
            throw bridge.FILE_CHANGED;
          }
          const next = await bridge.runMacro(doc, definition, path);
          if (loaded && tab(loaded.id)?.revision !== loaded.revision) throw new Error(label("工程已修改", "Project changed"));
          if (!modifies) return;
          const diskVersion = await bridge.saveProject(path, next, sourceVersion);
          if (runtime) void bridge.markSelfSavedPath(path).catch(() => {});
          if (loaded && tab(loaded.id)?.revision === loaded.revision) {
            if (!editDocument(() => next, loaded.id, definition.name)) throw new Error(label("无法载入宏结果", "Could not load macro result"));
            const tabAfter = tab(loaded.id)!;
            updateWorkspace((state) => markSaved(state, loaded.id, { revision: tabAfter.revision, path, diskVersion }));
          }
        }
        if (id) await enqueueFile(id, applyFile);
        else await applyFile();
        completed++;
      } catch (error) { errors.push(basename(path) + " · " + errorMessage(error)); }
    }
    if (hub.root === root) void scanProject(root);
    const progress = label("处理完成 ", "Processed ") + completed + "/" + assets.length;
    if (errors.length) throw new Error(progress + " · " + errors.join(" / "));
    return progress;
  }

  function captureStamp() {
    settle();
    if (!doc || !selection) { tell(label("先框选要捕获的像素。", "Select the pixels to capture.")); return; }
    const next = captureCustomBrush(target?.pixels ?? rendered.diffuse, doc.width, doc.height, selection);
    if (!next) return;
    setStamp(next);
    setSelection(null);
    pickTool("stamp");
  }

  function saveStamp(name: string) {
    if (!stamp) return;
    editDocument((doc) => {
      if ((doc.customBrushes?.length ?? 0) >= MAX_CUSTOM_BRUSHES) return doc;
      const id = crypto.randomUUID();
      const celId = "brush_" + id;
      return { ...doc, celStore: new Map(doc.celStore).set(celId, stamp.pixels),
        customBrushes: [...doc.customBrushes ?? [], { id, name, celId, w: stamp.w, h: stamp.h,
          tintMode: (brushLibrary.tools.stamp ?? initialBrush).stampTint, spacing: (brushLibrary.tools.stamp ?? initialBrush).stampSpacing }] };
    }, tabId, label("保存印章笔刷", "Save stamp"));
  }

  function loadStamp(id: string) {
    const saved = doc?.customBrushes?.find((brush) => brush.id === id);
    const pixels = saved && doc?.celStore.get(saved.celId);
    if (!saved || !pixels) return;
    setStamp({ w: saved.w, h: saved.h, pixels });
    patchBrush({ stampSpacing: saved.spacing, stampTint: saved.tintMode }, "stamp");
    setModal(null);
    pickTool("stamp");
  }

  function removeStamp(id: string) {
    editDocument((doc) => {
      const removed = doc.customBrushes?.find((brush) => brush.id === id);
      if (!removed) return doc;
      const customBrushes = doc.customBrushes!.filter((brush) => brush.id !== id);
      const keep = customBrushes.some(({ celId }) => celId === removed.celId) || referencedCelIds(doc).includes(removed.celId);
      const celStore = keep ? doc.celStore : new Map(doc.celStore);
      if (!keep) celStore.delete(removed.celId);
      return { ...doc, customBrushes, celStore };
    }, tabId, label("移除印章笔刷", "Remove stamp"));
  }

  function placeText(point: Point, raster = textStamp) {
    if (!target || target.alphaLock) {
      tell(label("请在可写图层放置文字，并关闭 Alpha Lock。", "Place text on an editable layer with Alpha Lock off."));
      return;
    }
    if (!raster) { showModal({ kind: "pixelTextAt", point }); return; }
    setFloat({ target, cut: null, image: createFloatingSelection(raster.pixels, raster.w, raster.h, point) });
    setPlaying(false);
    view.current?.focus();
  }

  async function openSample(kind: SampleKind) {
    if (kind === "potion" && runtime && !agentReadOnlyRef.current) {
      tryAgentDrawing();
      return;
    }
    const sample = runtime
      ? await bridge.exampleProject(kind)
      : await (await import("./core/webSamples")).readSample(kind);
    addDocument(pointCopy(sample, ""), null, true);
    tell(label("已打开示例副本 · 保存时请选择新位置", "Sample copy opened · Choose a new location to save"));
  }

  function createTemplate(kind: TemplateKind) {
    const name = templateOptions().find(([id]) => id === kind)![1];
    let doc = freshDocument(name, kind === "dungeon" ? 192 : kind === "ui" ? 64 : 32, kind === "dungeon" ? 128 : kind === "ui" ? 64 : 32);
    if (kind === "autotile") doc = { ...createAutoTileTemplate("blob47", 16).doc, name };
    if (kind === "ui") doc = { ...doc, metadata: setSlice9(doc.metadata, { l: 16, r: 16, t: 16, b: 16 }) };
    if (kind === "dungeon") {
      const tileset = createTilesetAsset(label("地牢地板", "Dungeon floor"), 16, 16);
      doc = addTilesetAsset(doc, tileset, new Map());
      doc = addTilemapLayer(doc, tileset.id, label("地牢瓦片", "Dungeon tiles"));
      const tile = new Uint8ClampedArray(16 * 16 * 4);
      for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        tile.set(x === 0 || y === 0 ? [51, 58, 69, 255] : [85, 96, 109, 255], (y * 16 + x) * 4);
      }
      doc = addTile(doc, tileset.id, tile);
      doc = { ...doc, tileConfig: { ...doc.tileConfig, showGrid: true } };
    }
    setModal(null);
    addDocument(doc, null, true);
  }

  function importSmart() {
    void choose(() => open({ multiple: false, title: t("import.smartSheet"),
      filters: [{ name: "PNG", extensions: ["png"] }] })).then(async (path) => {
      if (typeof path !== "string") return;
      addDocument(await bridge.importSmartSheet(path, { mode: "autoDetect" }), null, true);
      rememberPath(path);
    }).catch(fail);
  }

  function showWelcome(anchor: HTMLElement) {
    const items: MenuItem[] = settings.recentFiles.length
      ? settings.recentFiles.map(({ path }) => ({
          text: basename(path),
          icon: FileImage,
          action: () => { void openFile(path).catch(fail); },
          disabled: !runtime,
        }))
      : [{ text: label("暂无最近工程", "No recent projects"), icon: Clock, action: () => {}, disabled: true }];
    if (recoverySnapshots.length) {
      items.push(null, {
        text: label("恢复未保存工程", "Recover unsaved projects"),
        icon: RotateCcw,
        action: () => showModal({ kind: "recovery" }),
      });
    }
    showMenu(anchor, items);
  }

  function showAudioTrack() {
    setFocus(false);
    adjust({ collapseTimeline: false });
    setAudioRequested(true);
  }

  function turnStamp(flags: TileTransform) {
    if (editor?.tiles.stamp) patchEditor({ tiles: { ...editor.tiles, stamp: transformTileStamp(editor.tiles.stamp, flags) } });
  }

  function toggleMotionPath() {
    if (!doc || !editor) return;
    const socket = doc.metadata.sockets.find(({ id }) => id === editor.annotationId) ?? doc.metadata.sockets[0];
    const target = socket ? { kind: "socket", id: socket.id } as const : { kind: "layer", id: doc.layers[layer].id } as const;
    patchEditor({ motion: { ...editor.motion, target: editor.motion.target ? null : target } });
  }

  function frameStep(offset: number) {
    if (doc) changeCell((frame + offset + doc.frames.length) % doc.frames.length);
  }
  function newFrame() {
    settle();
    setPlaying(false);
    editDocument((doc) => insertFrame(doc));
  }
  function togglePlayback() {
    if (!doc) return;
    settle();
    setPlaying(!playing);
    view.current?.focus();
  }

  function cancelInteraction() {
    if (drawing) { drawing.cancel(); return; }
    if (view.current?.cancel()) return;
    if (floatRef.current) setFloat(null);
    else if (picked.ids.length > 1) patchEditor({ layerSelection: undefined });
    else if (selection) setSelection(null);
    else if (tool === "stamp") pickTool("pencil");
    else setPlaying(false);
  }

  function openPalette(mode: PaletteMode) {
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setSpace(false);
    if (mode === "navigate") setPlaying(false);
    setPaletteOpen(mode);
  }

  const keys: ShortcutActions = {
    blocked: () => Boolean(menu || modal || macro || historyAnchor || paletteOpen || nativeDialogRef.current || splashOpen || tourOpen),
    available: (id) => !id.startsWith("tile") || id === "tileGrid" || doc?.layers[layer].kind === "tilemap",
    floating: () => Boolean(floatRef.current), moving: () => (tool === "move" || editingOutline) && !!doc,
    tool, restoreAfterErase: (previous) => { if (tool === "eraser") pickTool(previous); },
    selectTool: (next) => {
      if (next === toolFamily(next) && next === toolFamily(tool)) {
        const modes = familyModes(next).filter((id) => id !== "stamp" || stamp);
        pickTool(modes[(modes.indexOf(tool) + 1) % modes.length]);
      } else pickTool(next);
    },
    pan: setSpace, holdOnion: setOnionHeld,
    nudge: (x, y) => {
      const edit = floatRef.current;
      if (edit) setFloat({ ...edit, image: translateFloating(edit.image, x, y) });
      else if (editingOutline && doc && selection) setSelection(moveOutline(selection, { x, y }, doc.width, doc.height));
      else if (tool === "move") commitLayerMove(picked.ids, { x, y });
    },
    new: () => showModal({ kind: "new" }), open: () => requestOpen(),
    save: () => { if (active) void saveDocument(active.id); }, saveAs: () => { if (active) void saveDocument(active.id, true); },
    restorePoints: () => { if (runtime) showModal({ kind: "restorePoints" }); },
    saveAll: () => openSaves(), nextTab: () => stepTab(1), previousTab: () => stepTab(-1),
    close: () => requestClose(), reopen: () => { void reopenClosed().catch(fail); }, export: () => { if (doc) showModal({ kind: "export" }); }, sync: requestSync,
    selectAll: () => { if (doc) { dropFloat(); setSelection(rectangleSelection(fullCanvas(doc), doc.width, doc.height)); } },
    deselect: () => { dropFloat(); setSelection(null); },
    invert: () => { if (doc) { dropFloat(); setSelection(invertSelection(tab()?.selection ?? null, doc.width, doc.height)); } },
    transform: () => transform("start"), cut: () => copy(true), copy: () => copy(false), paste, clear: () => clearPixels(),
    captureSprite: () => { if (doc) showModal({ kind: "sprites", capture: true }); },
    spriteLibrary: () => showModal({ kind: "sprites", capture: false }),
    undo: () => historyStep(false), redo: () => historyStep(true), layer: () => appendLayer(),
    groupLayers: () => layerAction("group"), ungroupLayers: () => layerAction("ungroup"),
    duplicateLayers: () => layerAction("duplicate"),
    renameLayer: () => { if (doc) renameLayer(doc.layers[layer].id); },
    merge: () => { settle(); editDocument(mergeDown); }, frame: newFrame,
    actual: () => view.current?.scale(1), fit: () => view.current?.fit(),
    grid: () => { if (editor) patchEditor({ grid: !editor.grid }); },
    tileGrid: toggleTileGrid, wrap: toggleWrap, swap: swapColors, help: () => showModal({ kind: "keys" }),
    commandPalette: () => openPalette("commands"),
    quickNavigate: () => openPalette("navigate"),
    focus: () => setFocus((value) => !value), cancel: cancelInteraction,
    enter: () => { if (floatRef.current) dropFloat(); else if (!view.current?.confirm?.()) togglePlayback(); },
    previousFrame: () => frameStep(-1), nextFrame: () => frameStep(1),
    smallerBrush: () => stepBrush(-1), largerBrush: () => stepBrush(1),
    projectHub: () => setHubOpen((open) => !open),
    macroLibrary: () => openMacro(),
    valueCheck: () => { if (active) updateWorkspace((state) => setTabView(state, tabId, { valueCheck: !active.valueCheck })); },
    split: () => { if (active) changeSplit({ ...active.splitView, enabled: !active.splitView.enabled }); },
    captureBrush: captureStamp,
    motionPath: toggleMotionPath,
    clipping: () => { if (doc) editDocument((doc) => toggleClippingMask(doc, doc.layers[layer].id), tabId,
      label("剪贴蒙版", "Clipping mask")); },
    tileRotate: () => turnStamp({ rot90: true }), tileFlipH: () => turnStamp({ flipH: true }), tileFlipV: () => turnStamp({ flipV: true }),
  };
  const keyActions = useRef(keys);
  keyActions.current = keys;
  useEffect(() => installShortcuts(() => keyActions.current, window, () => bindingsRef.current), []);

  const noDoc = !doc;
  const selectedLayer = doc?.layers[layer];
  const assetMenu: MenuItem[] = [
    { text: t("document.open"), icon: FolderOpen, action: keys.open, keys: shortcut("open"), disabled: !runtime },
    { text: t("import.aseprite"), icon: FileImage, action: () => requestOpen(["ase", "aseprite"]), disabled: !runtime },
    { text: t("import.gif"), icon: Film, action: () => requestOpen(["gif"]), disabled: !runtime },
    { text: label("精灵表可视化切片导入…", "Visual sprite sheet slicer…"), icon: Scissors, action: () => op("slice") },
    { text: t("import.smartSheet"), icon: Wand2, action: importSmart, disabled: !runtime },
    { text: label("概念图智能像素化…", "Pixelate concept image…"), icon: Sparkles, action: () => showModal({ kind: "pixelate" }) },
  ];
  const menus: [string, MenuItem[]][] = [
    [label("文件", "File"), [
      { text: t("document.new"), icon: FilePlus2, action: keys.new, keys: shortcut("new") },
      { text: t("document.recent"), icon: Clock, action: () => { if (welcomeButton.current) showWelcome(welcomeButton.current); } },
      { text: label("新建 Auto-Tile 模板", "New autotile template"), icon: Grid2X2, action: () => op("template") },
      ...assetMenu, null,
      { text: t("common.save"), icon: Save, action: keys.save, keys: shortcut("save"), disabled: noDoc || !runtime },
      { text: label("批量保存…", "Save multiple projects…"), icon: Layers, action: keys.saveAll, keys: shortcut("saveAll"), disabled: noDoc || !runtime },
      { text: label("工程还原点…", "Restore points…"), icon: Bookmark, action: keys.restorePoints, keys: shortcut("restorePoints"), disabled: !runtime },
      { text: label("另存为", "Save as"), icon: Save, action: keys.saveAs, keys: shortcut("saveAs"), disabled: noDoc || !runtime },
      { text: label("导出与引擎预设", "Export and engine profiles"), icon: Download, action: keys.export, keys: shortcut("export"), disabled: noDoc },
      { text: label("导出位图字体…", "Export bitmap font…"), icon: Type, action: () => showModal({ kind: "bmfont" }), disabled: noDoc },
      { text: label("重新打开关闭的工程", "Reopen closed project"), icon: RotateCcw, action: keys.reopen, keys: shortcut("reopen"), disabled: !closedTabs.length },
      { text: label("上一个工程", "Previous project"), action: keys.previousTab, keys: shortcut("previousTab"), disabled: state.tabs.length < 2 },
      { text: label("下一个工程", "Next project"), action: keys.nextTab, keys: shortcut("nextTab"), disabled: state.tabs.length < 2 },
      { text: label("关闭标签", "Close tab"), icon: X, action: keys.close, keys: shortcut("close"), disabled: noDoc },
    ]],
    [label("编辑", "Edit"), [
      { text: t("edit.undo"), icon: Undo2, action: keys.undo, keys: shortcut("undo"), disabled: !active?.history.undoDepth },
      { text: t("edit.redo"), icon: Redo2, action: keys.redo, keys: shortcut("redo"), disabled: !active?.history.redoDepth }, null,
      { text: label("剪切", "Cut"), icon: Scissors, action: keys.cut, keys: shortcut("cut"), disabled: !target || target.alphaLock },
      { text: label("复制", "Copy"), icon: Copy, action: keys.copy, keys: shortcut("copy"), disabled: !target },
      { text: label("粘贴", "Paste"), icon: Clipboard, action: keys.paste, keys: shortcut("paste"), disabled: !target || target.alphaLock },
      { text: label("收藏为素材…", "Capture sprite…"), icon: Stamp, action: keys.captureSprite, keys: shortcut("captureSprite"), disabled: noDoc },
      { text: label("多帧素材库…", "Sprite library…"), icon: Grid2X2, action: keys.spriteLibrary, keys: shortcut("spriteLibrary") },
      { text: label("清除", "Clear"), icon: Trash2, action: keys.clear, keys: shortcut("clear"), disabled: !target || target.alphaLock }, null,
      { text: label("全选", "Select all"), icon: Scan, action: keys.selectAll, keys: shortcut("selectAll"), disabled: noDoc },
      { text: label("取消选区", "Deselect"), icon: X, action: keys.deselect, keys: shortcut("deselect"), disabled: !selection && !floating },
      { text: label("反选", "Invert selection"), icon: Contrast, action: keys.invert, keys: shortcut("invert"), disabled: noDoc },
      { text: label("自由变换", "Free transform"), icon: Move, action: keys.transform, keys: shortcut("transform"), disabled: !target || target.alphaLock },
      { text: label("像素错切变形…", "Pixel shear / skew…"), icon: SlidersHorizontal, action: () => op("shear"), disabled: noDoc },
      ...([["expand", label("扩展选区…", "Expand selection…")], ["contract", label("收缩选区…", "Contract selection…")],
        ["border", label("边界选区…", "Selection border…")], ["stroke", label("选区描边…", "Stroke selection…")]] as const)
        .map(([operation, text]) => ({ text, icon: Scan, action: () => showModal({ kind: "modifySelection", operation }),
          disabled: !selection || operation === "stroke" && (!target || target.alphaLock) })),
      { text: label("捕获印章笔刷", "Capture stamp"), icon: Stamp, action: captureStamp, keys: shortcut("captureBrush"), disabled: !selection },
      { text: label("工程印章笔刷…", "Project stamps…"), icon: Brush, action: () => showModal({ kind: "brushes" }), disabled: noDoc },
      { text: label("跨帧批量变换…", "Batch cel transform…"), icon: Layers, action: () => showModal({ kind: "batch" }), disabled: noDoc },
    ]],
    [label("画布", "Canvas"), [
      { text: label("调整画布尺寸", "Resize canvas"), icon: Maximize2, action: () => showModal({ kind: "resize" }), disabled: noDoc },
      { text: label("整图缩放", "Scale image"), icon: Image, action: () => op("scale"), disabled: noDoc },
      { text: label("按选区裁切", "Crop to selection"), icon: Crop, action: cropSelection, disabled: !selection?.bounds.w },
      { text: label("自动裁切透明边缘", "Trim transparent edges"), icon: Scissors, action: () => op("trim"), disabled: noDoc },
      { text: label("循环偏移", "Wrap offset"), icon: Repeat2, action: () => op("offset"), disabled: noDoc },
      { text: label("2:1 等距立方体 / 菱形模板…", "2:1 Isometric cube / diamond…"), icon: Grid2X2, action: () => op("isoCube"), disabled: noDoc }, null,
      { text: label("旋转 90° 顺时针", "Rotate 90° clockwise"), icon: RotateCw, action: () => flipOrRotate(90), disabled: noDoc },
      { text: label("旋转 90° 逆时针", "Rotate 90° counterclockwise"), icon: RotateCcw, action: () => flipOrRotate(-90), disabled: noDoc },
      { text: label("旋转 180°", "Rotate 180°"), icon: RotateCw, action: () => flipOrRotate(180), disabled: noDoc },
      { text: label("水平翻转", "Flip horizontally"), icon: FlipHorizontal2, action: () => flipOrRotate("x"), disabled: noDoc },
      { text: label("垂直翻转", "Flip vertically"), icon: FlipVertical2, action: () => flipOrRotate("y"), disabled: noDoc },
    ]],
    [label("图层", "Layer"), [
      { text: label("新建图层", "New layer"), icon: Plus, action: keys.layer, keys: shortcut("layer"), disabled: noDoc },
      { text: label("新建图层组", "New group"), icon: Folder, action: () => appendLayer(true), disabled: noDoc },
      { text: label("重命名图层", "Rename layer"), icon: Tag, action: keys.renameLayer, keys: shortcut("renameLayer"), disabled: noDoc },
      { text: label("编组", "Group layers"), icon: Folder, action: keys.groupLayers, keys: shortcut("groupLayers"), disabled: noDoc },
      { text: label("解组", "Ungroup layers"), icon: FolderOpen, action: keys.ungroupLayers, keys: shortcut("ungroupLayers"), disabled: selectedLayer?.kind !== "group" },
      { text: label("复制图层", "Duplicate layer"), icon: Copy, action: keys.duplicateLayers, keys: shortcut("duplicateLayers"), disabled: noDoc },
      { text: label("删除图层", "Delete layer"), icon: Trash2, action: () => layerAction("delete"),
        disabled: (doc?.layers.length ?? 0) < 2 }, null,
      { text: label("剪贴蒙版", "Clipping mask"), icon: CornerDownRight, action: keys.clipping, keys: shortcut("clipping"),
        checked: Boolean(selectedLayer?.clippingMask), disabled: selectedLayer?.kind !== "raster" },
      { text: label("实时图层特效…", "Live layer effects…"), icon: Sparkles, action: () => { if (selectedLayer) showModal({ kind: "liveFx", layerId: selectedLayer.id }); },
        disabled: !selectedLayer || selectedLayer.kind === "reference" },
      { text: label("向下合并", "Merge down"), icon: Merge, action: keys.merge, keys: shortcut("merge"), disabled: (doc?.layers.length ?? 0) < 2 },
      { text: label("合并可见图层", "Merge visible"), icon: Layers, action: () => editDocument((doc) => mergeVisible(doc, label("合并可见图层", "Merged layers"))), disabled: noDoc },
      { text: label("拼合图像", "Flatten image"), icon: Layers, action: () => editDocument((doc) => flattenAll(doc, label("拼合图像", "Flattened image"))), disabled: noDoc },
    ]],
    [label("滤镜", "Filters"), [
      { text: label("自动描边…", "Outline…"), icon: Sparkles, action: () => op("outline"), disabled: noDoc },
      { text: label("像素投影…", "Drop shadow…"), icon: Layers, action: () => op("dropShadow"), disabled: noDoc },
      { text: label("颜色量化到调色板…", "Quantize to palette…"), icon: Palette, action: () => op("quantize"), disabled: noDoc },
      { text: label("HSV 色彩调整…", "Adjust HSV…"), icon: SlidersHorizontal, action: () => op("hsv"), disabled: noDoc },
      { text: label("亮度与对比度…", "Brightness and contrast…"), icon: Contrast, action: () => op("contrast"), disabled: noDoc },
      { text: label("颜色替换…", "Replace color…"), icon: Palette, action: () => op("replace"), disabled: noDoc }, null,
      { text: label("灰度化", "Convert to grayscale"), icon: Contrast, action: () => runFilter("gray"), disabled: noDoc },
      { text: label("反相", "Invert colors"), icon: Blend, action: () => runFilter("invert"), disabled: noDoc },
      { text: label("标记孤立像素", "Select isolated pixels"), icon: WandSparkles, action: () => {
        if (doc && target) { setSelection(findIsolatedPixels(target.pixels, doc.width, doc.height, selection)); pickTool("select"); }
      }, disabled: !target },
      { text: label("移除孤立像素", "Remove isolated pixels"), icon: Sparkles, action: () => runFilter("stray"), disabled: noDoc },
      { text: label("动作扩展库…", "Action library…"), icon: Play, keys: shortcut("macroLibrary"), action: keys.macroLibrary, disabled: !runtime },
      { text: label("批量 AI 资产风格统一管线…", "Batch AI asset style pipeline…"), icon: Sparkles, action: () => showModal({ kind: "stylePipeline" }) },
    ]],
    [label("动画", "Animation"), [
      { text: label("批量脚底贴地对齐（全部帧）", "Align all frames to ground"), icon: ArrowDownToLine,
        action: () => editDocument((d) => alignFramesToGround(d, d.frames.map((_, i) => i), "bottom"), tabId, label("批量脚底贴地对齐", "Align frames to ground")),
        disabled: noDoc || (doc?.frames.length ?? 0) < 2 },
      { text: label("残影、拉丝与二次运动…", "Afterimages, smears and secondary motion…"), icon: Activity, action: () => showModal({ kind: "motion" }), disabled: noDoc },
      { text: label("运动轨迹", "Motion path"), icon: Activity, action: keys.motionPath, keys: shortcut("motionPath"), checked: Boolean(motionTarget), disabled: noDoc },
      { text: label("音频轨", "Audio track"), icon: Music, action: showAudioTrack, disabled: noDoc },
    ]],
    [label("视图", "View"), [
      { text: label("快速定位…", "Quick navigation…"), icon: Search, action: keys.quickNavigate, keys: shortcut("quickNavigate") },
      { text: label("工作区布局", "Workspace layout"), icon: Columns2,
        children: layoutMenu(layoutControls, (inspector) => { setFocus(false); setSidebarOpen(true); if (doc) patchEditor({ inspector }); }) },
      { text: label("显示时间轴", "Show timeline"), icon: Film, checked: !focus && !layout.collapseTimeline, disabled: noDoc,
        action: () => { setFocus(false); adjust({ collapseTimeline: !focus && !layout.collapseTimeline }); } }, null,
      { text: label("适应窗口", "Fit view"), icon: Focus, action: keys.fit, keys: shortcut("fit"), disabled: noDoc },
      { text: label("实际像素 100%", "Actual pixels 100%"), icon: Maximize2, action: keys.actual, keys: shortcut("actual"), disabled: noDoc },
      { text: label("像素网格", "Pixel grid"), icon: Grid3X3, action: keys.grid, keys: shortcut("grid"), checked: editor?.grid ?? false, disabled: noDoc },
      { text: label("瓦片网格", "Tile grid"), icon: Grid2X2, action: toggleTileGrid, keys: shortcut("tileGrid"), checked: doc?.tileConfig.showGrid ?? false, disabled: noDoc },
      { text: label("3×3 平铺", "3×3 tile wrap"), icon: Repeat2, action: toggleWrap, keys: shortcut("wrap"),
        checked: Boolean(doc?.tileConfig.wrapX || doc?.tileConfig.wrapY), disabled: noDoc },
      { text: label("作品检查与用色分析…", "Artwork inspection and color usage…"), icon: Scan, action: () => showModal({ kind: "artCheck" }), disabled: noDoc },
      { text: t("view.valueCheck"), icon: Contrast, action: keys.valueCheck, keys: shortcut("valueCheck"), checked: active?.valueCheck, disabled: noDoc },
      { text: t("view.split"), icon: Columns2, action: keys.split, keys: shortcut("split"), checked: active?.splitView.enabled, disabled: noDoc },
      { text: label("2D 光照预览", "2D lighting preview"), icon: Sun, action: toggleLight, checked: Boolean(editor?.pbr?.previewLighting), disabled: noDoc },
      { text: label("深色画布底纹", "Dark canvas background"), icon: Moon, action: () => patchEditor({ dark: canvasChecker !== "dark" }),
        checked: canvasChecker === "dark", disabled: noDoc },
      { text: label(resolvedTheme === "dark" ? "切换浅色主题" : "切换深色主题", resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"),
        icon: resolvedTheme === "dark" ? Sun : Moon, action: () => toggleAppearance() },
      { text: label("显示游戏标注", "Show game annotations"), icon: Eye, action: () => patchEditor({ annotationsVisible: !editor.annotationsVisible }),
        checked: editor?.annotationsVisible ?? false, disabled: noDoc },
      { text: label("显示参考线", "Show ruler guides"), icon: Ruler, action: () => { if (editor) patchEditor({ guides: { ...editor.guides, visible: !editor.guides.visible } }); },
        checked: editor?.guides.visible ?? false, disabled: noDoc },
      { text: label("帧差异高亮检查", "Frame diff highlight"), icon: GitCompareArrows, action: () => { if (editor) patchEditor({ frameDiff: !editor.frameDiff }); },
        checked: editor?.frameDiff ?? false, disabled: noDoc || (doc?.frames.length ?? 0) < 2 },
      { text: label("Agent 作画前后对比…", "Compare Agent edits…"), icon: Sparkles, action: () => showModal({ kind: "agentCompare" }), disabled: !lastAgentEdit },
      { text: label("卷帘视觉对比…", "Visual diff wipe compare…"), icon: Columns2, action: () => {
        if (!active || !doc) return;
        const snap = active.historySnapshots.find((s) => s && s.width === doc.width && s.height === doc.height);
        const base = diffBaselineRef.current.get(active.id);
        const matchBase = base && (!base.frameId || base.frameId === doc.frames[frame].id)
          && base.width === doc.width && base.height === doc.height ? base : null;
        const prevFramePixels = frame > 0 ? compositeFrame(doc, frame - 1, { forExport: true, variantId: variant }) : null;
        if (matchBase) {
          setVisualDiff({ beforeLabel: matchBase.label, beforePixels: matchBase.pixels, width: doc.width, height: doc.height });
        } else if (snap) {
          setVisualDiff({ beforeLabel: snap.label || label("历史快照", "History snapshot"), beforePixels: snap.pixels, width: doc.width, height: doc.height });
        } else if (prevFramePixels) {
          setVisualDiff({ beforeLabel: label(`第 ${frame} 帧`, `Frame ${frame}`), beforePixels: prevFramePixels, width: doc.width, height: doc.height });
        } else {
          setVisualDiff({ beforeLabel: label("空白基线", "Blank baseline"), beforePixels: blankPixels(doc.width, doc.height), width: doc.width, height: doc.height });
        }
      }, disabled: noDoc },
      { text: label("保存当前帧为对比基准", "Capture frame as visual diff baseline"), icon: Save, action: () => {
        if (!active || !doc) return;
        diffBaselineRef.current.set(active.id, {
          width: doc.width,
          height: doc.height,
          pixels: rendered.diffuse.slice(),
          label: label(`基准 · 第 ${frame + 1} 帧`, `Baseline · Frame ${frame + 1}`),
        });
        tell(label("已保存视觉对比基准，后续改动可通过「视图 → 卷帘视觉对比」验收", "Captured visual diff baseline — open View → Visual Diff anytime"));
      }, disabled: noDoc },
      { text: label("悬浮参考图板", "Floating reference board"), icon: PictureInPicture2, action: () => setRefBoardOpen((open) => !open),
        checked: refBoardOpen },
      { text: label("专注模式", "Focus mode"), icon: Focus, action: keys.focus, keys: shortcut("focus"), checked: focus },
      { text: t("workspace.title"), icon: PanelLeftOpen, action: keys.projectHub, keys: shortcut("projectHub"), checked: hubOpen },
    ]],
    [label("引擎", "Engine"), [
      { text: label("导出与引擎预设", "Export and engine profiles"), icon: Download, action: keys.export, keys: shortcut("export"), disabled: noDoc },
      { text: label("立即同步全部预设", "Sync all profiles now"), icon: RefreshCw, action: requestSync, keys: shortcut("sync"), disabled: !hasProfiles || currentSync?.running },
      { text: label("打开引擎检查器", "Open Engine inspector"), icon: Gamepad2, action: () => { setFocus(false); patchEditor({ inspector: "engine" }); }, disabled: noDoc },
    ]],
    [label("帮助", "Help"), [
      { text: t("settings.title"), icon: SettingsIcon, action: () => showModal({ kind: "settings" }) },
      { text: t("settings.shortcuts"), icon: Keyboard, action: keys.help, keys: shortcut("help") },
      null,
      { text: label("AI Agent 与 MCP 连接中心…", "AI Agent & MCP Hub…"), icon: Cpu, action: () => showModal({ kind: "agentConnect" }) },
      { text: label("新手引导与功能导览", "Interactive feature tour"), icon: Sparkles, action: openTour },
      null,
      { text: label("作品商用与开源协议", "Artwork and licensing"), icon: FileText, action: () => showModal({ kind: "license" }) },
      {
        text: updateState.kind === "available"
          ? `${t("update.check")} (v${updateState.version})`
          : t("update.check"),
        icon: RefreshCw,
        action: openUpdateDialog,
      },
    ]],
  ];

  const symmetryMenu: MenuItem[] = editor ? [
    ...([["none", label("关闭", "Off")], ["horizontal", label("水平", "Horizontal")],
      ["vertical", label("垂直", "Vertical")], ["both", label("十字四向", "Four-way")]] as const).map(([mode, text]) => ({
      text, checked: editor.symmetry.mode === mode, action: () => patchEditor({ symmetry: { ...editor.symmetry, mode } }),
    })), null,
    ...([4, 6, 8, 12] as const).map((segments) => ({
      text: label("径向 ", "Radial ") + segments, checked: editor.symmetry.mode === "radial" && editor.symmetry.segments === segments,
      action: () => patchEditor({ symmetry: { ...editor.symmetry, mode: "radial", segments } }),
    })),
    { text: label("万花筒镜像", "Kaleidoscope mirror"), checked: Boolean(editor.symmetry.kaleidoscope),
      action: () => patchEditor({ symmetry: { ...editor.symmetry, kaleidoscope: !editor.symmetry.kaleidoscope } }),
      disabled: editor.symmetry.mode !== "radial" },
    { text: label("居中参考线", "Center guides"), action: () => patchEditor({ symmetry: { ...editor.symmetry, axisX: undefined, axisY: undefined, center: undefined } }),
      disabled: editor.symmetry.mode === "none" },
  ] : [];

  const guidesMenu: MenuItem[] = editor && doc ? [
    { text: label("显示参考线", "Show guides"), checked: editor.guides.visible,
      action: () => patchEditor({ guides: { ...editor.guides, visible: !editor.guides.visible } }) },
    { text: label("移动时吸附到参考线", "Snap to guides"), checked: editor.guides.snap,
      action: () => patchEditor({ guides: { ...editor.guides, snap: !editor.guides.snap } }) },
    { text: label("锁定参考线", "Lock guides"), checked: editor.guides.locked,
      action: () => patchEditor({ guides: { ...editor.guides, locked: !editor.guides.locked } }) },
    null,
    { text: label("添加垂直中线", "Add vertical center guide"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, { id: `guide_x_${Date.now()}`, axis: "x", pos: Math.round(doc.width / 2) }] } }) },
    { text: label("添加水平中线", "Add horizontal center guide"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, { id: `guide_y_${Date.now()}`, axis: "y", pos: Math.round(doc.height / 2) }] } }) },
    { text: label("添加十字中线", "Add center crosshair guides"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, ...createCenterGuides(doc.width, doc.height)] } }) },
    null,
    { text: label("清除全部参考线", "Clear all guides"), disabled: editor.guides.items.length === 0,
      action: () => patchEditor({ guides: { ...editor.guides, items: [] } }) },
  ] : [];

  const strip = useRef<HTMLDivElement>(null);
  const tabDragRef = useRef<{
    pointerId: number;
    id: string;
    from: number;
    title: string;
    dirty: boolean;
    originX: number;
    originY: number;
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    metrics: readonly DragItemMetric[];
    moved: boolean;
    cleanup: () => void;
  } | null>(null);
  const tabGhostRef = useRef<HTMLDivElement>(null);
  const suppressTabClickRef = useRef(false);
  const suppressTabClickTimerRef = useRef(0);
  const [tabGhost, setTabGhost] = useState<{
    id: string;
    from: number;
    title: string;
    dirty: boolean;
    x: number;
    y: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    metrics: readonly DragItemMetric[];
    outside: boolean;
  } | null>(null);
  const [tabDrop, setTabDrop] = useState<{ slot: number; x: number } | null>(null);

  useLayoutEffect(() => {
    const tabs = strip.current;
    if (!tabs) return;
    const reveal = () => tabs.querySelector(".doc-tab.current")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(tabs);
    return () => observer.disconnect();
  }, [tabId, agent.assigned, agent.drawings.size, agent.unseen]);

  useEffect(() => () => {
    tabDragRef.current?.cleanup();
    if (suppressTabClickTimerRef.current) {
      window.clearTimeout(suppressTabClickTimerRef.current);
      suppressTabClickTimerRef.current = 0;
    }
  }, []);

  function computeTabDrop(
    clientX: number,
    drag: { from: number; offsetX: number; metrics: readonly DragItemMetric[] },
  ): { slot: number; x: number } | null {
    const scroller = strip.current;
    if (!scroller || !drag.metrics.length) return null;
    const rect = scroller.getBoundingClientRect();
    const contentX = clientX - rect.left + scroller.scrollLeft;
    const ghostLeft = contentX - drag.offsetX;
    const slot = computeReorderSlot(drag.metrics, drag.from, ghostLeft);
    let x: number;
    if (slot === 0) {
      x = Math.max(2, drag.metrics[0].left - 3);
    } else if (slot >= drag.metrics.length) {
      const last = drag.metrics[drag.metrics.length - 1];
      x = last.left + last.width + 1;
    } else {
      const prev = drag.metrics[slot - 1];
      const next = drag.metrics[slot];
      x = Math.round((prev.left + prev.width + next.left) / 2) - 1;
    }
    return { slot, x };
  }

  useEffect(() => {
    if (!tabGhost) return;
    const prevCursor = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    let rafId = 0;
    function tick() {
      const drag = tabDragRef.current;
      const scroller = strip.current;
      if (drag?.moved && scroller && scroller.scrollWidth > scroller.clientWidth) {
        const rect = scroller.getBoundingClientRect();
        const dx = drag.x < rect.left + 20 ? -8 : drag.x > rect.right - 20 ? 8 : 0;
        if (dx) {
          const prevScroll = scroller.scrollLeft;
          scroller.scrollLeft += dx;
          if (scroller.scrollLeft !== prevScroll) {
            const nextDrop = computeTabDrop(drag.x, drag);
            if (nextDrop) {
              setTabDrop((prev) => (prev && prev.slot === nextDrop.slot && prev.x === nextDrop.x ? prev : nextDrop));
            }
          }
        }
      }
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      document.body.style.cursor = prevCursor;
    };
  }, [tabGhost]);

  function startTabDrag(event: ReactPointerEvent<HTMLButtonElement>, item: DocTab, index: number, title: string) {
    if (event.button !== 0 || tabDragRef.current || workspace.current.tabs.length <= 1) return;
    if (suppressTabClickTimerRef.current) {
      window.clearTimeout(suppressTabClickTimerRef.current);
      suppressTabClickTimerRef.current = 0;
    }
    suppressTabClickRef.current = false;
    const scroller = strip.current;
    const metrics: DragItemMetric[] = Array.from(scroller?.querySelectorAll<HTMLElement>(".doc-tab") ?? [])
      .map((el) => ({ left: el.offsetLeft, width: el.offsetWidth }));
    if (metrics.length <= 1 || !metrics[index]) return;
    const card = event.currentTarget.closest<HTMLElement>(".doc-tab")?.getBoundingClientRect();
    const offsetX = card ? event.clientX - card.left : metrics[index].width / 2;
    const offsetY = card ? event.clientY - card.top : 12;
    const width = card ? card.width : metrics[index].width;
    const height = card ? card.height : 25;
    const dirty = isTabDirty(item);

    const onMove = (moveEvent: PointerEvent) => {
      const drag = tabDragRef.current;
      if (!drag || moveEvent.pointerId !== drag.pointerId) return;
      drag.x = moveEvent.clientX;
      drag.y = moveEvent.clientY;
      if (!drag.moved) {
        if (Math.hypot(drag.x - drag.originX, drag.y - drag.originY) < 4) return;
        drag.moved = true;
        suppressTabClickRef.current = true;
      }
      moveEvent.preventDefault();
      const bar = strip.current?.closest<HTMLElement>(".docbar") ?? strip.current;
      const barRect = bar?.getBoundingClientRect();
      const outside = barRect ? (drag.y < barRect.top - 44 || drag.y > barRect.bottom + 44) : false;
      const nextDrop = computeTabDrop(drag.x, drag);
      if (nextDrop) {
        setTabDrop((prev) => (prev && prev.slot === nextDrop.slot && prev.x === nextDrop.x ? prev : nextDrop));
      }
      if (tabGhostRef.current) {
        tabGhostRef.current.style.transform = `translate3d(${Math.round(drag.x - drag.offsetX)}px, ${Math.round(drag.y - drag.offsetY)}px, 0)`;
      }
      setTabGhost((prev) => (
        prev && prev.id === drag.id && prev.outside === outside
          ? prev
          : {
              id: drag.id,
              from: drag.from,
              title: drag.title,
              dirty: drag.dirty,
              x: drag.x,
              y: drag.y,
              offsetX: drag.offsetX,
              offsetY: drag.offsetY,
              width: drag.width,
              height: drag.height,
              metrics: drag.metrics,
              outside,
            }
      ));
    };

    const finish = (endEvent: PointerEvent | null, cancelled: boolean) => {
      const drag = tabDragRef.current;
      if (!drag) return;
      if (endEvent && endEvent.pointerId !== drag.pointerId) return;
      drag.cleanup();
      tabDragRef.current = null;
      setTabGhost(null);
      setTabDrop(null);
      if (drag.moved) {
        if (suppressTabClickTimerRef.current) window.clearTimeout(suppressTabClickTimerRef.current);
        suppressTabClickTimerRef.current = window.setTimeout(() => {
          suppressTabClickRef.current = false;
          suppressTabClickTimerRef.current = 0;
        }, 50);
      }
      if (cancelled || !drag.moved || !endEvent) return;
      const bar = strip.current?.closest<HTMLElement>(".docbar") ?? strip.current;
      const barRect = bar?.getBoundingClientRect();
      if (barRect && (endEvent.clientY < barRect.top - 44 || endEvent.clientY > barRect.bottom + 44)) return;
      const drop = computeTabDrop(endEvent.clientX, drag);
      if (!drop) return;
      const currentFrom = workspace.current.tabs.findIndex((tabItem) => tabItem.id === drag.id);
      if (currentFrom < 0 || drop.slot === currentFrom || drop.slot === currentFrom + 1) return;
      updateWorkspace((previous) => reorderTab(previous, currentFrom, drop.slot));
    };

    const onUp = (upEvent: PointerEvent) => finish(upEvent, false);
    const onCancel = (cancelEvent: PointerEvent) => finish(cancelEvent, true);
    const onBlur = () => finish(null, true);
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
    };

    tabDragRef.current = {
      pointerId: event.pointerId,
      id: item.id,
      from: index,
      title,
      dirty,
      originX: event.clientX,
      originY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      offsetX,
      offsetY,
      width,
      height,
      metrics,
      moved: false,
      cleanup,
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
  }

  function guardTabClick(event: SyntheticEvent) {
    if (!suppressTabClickRef.current) return;
    suppressTabClickRef.current = false;
    if (suppressTabClickTimerRef.current) {
      window.clearTimeout(suppressTabClickTimerRef.current);
      suppressTabClickTimerRef.current = 0;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const syncMode = !hasProfiles ? "empty" : currentSync?.running ? "running" : currentSync?.error ? "error" : synced ? "synced" : "pending";
  const syncTitle = !hasProfiles ? label("无引擎预设", "No engine profiles") : currentSync?.error ? currentSync.error
    : currentSync?.running ? label("正在同步引擎", "Syncing engine profiles")
      : shortcutTitle(synced ? label("已同步", "Synced") : label("未同步更改", "Changes pending"), "sync");
  const canvasActions = useMemo<ViewActions>(() => ({
    fit: () => view.current?.fit(), scale: (ratio) => view.current?.scale(ratio),
    step: (direction) => view.current?.step(direction), focus: () => view.current?.focus(),
    settle: () => view.current?.settle(), cancel: () => view.current?.cancel() ?? false,
  }), []);

  async function testExport(profile: ExportProfile, options?: OneOffExport) {
    const item = tab();
    if (!item) throw new Error(label("工程已关闭。", "Project is closed."));
    const result = await enqueueFile(item.id, () => exportOne(currentDoc(item), item.path, profile, { options }));
    if (!result.success) throw new Error(result.error ?? label("导出失败。", "Export failed."));
    const message = syncDescription([result]);
    tell(label("已导出 · ", "Exported · ") + message);
    return message;
  }

  function handleWindowMinimize() {
    if (runtime) void getCurrentWindow().minimize().catch(fail);
  }

  function handleWindowToggleMaximize() {
    if (runtime) void getCurrentWindow().toggleMaximize().catch(fail);
  }

  function handleWindowClose() {
    if (!runtime) return;
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setPaletteOpen(false);
    void getCurrentWindow().close().catch(fail);
  }

  const toolPaletteIcons: Record<string, LucideIcon> = {
    pencil: Pencil, eraser: Eraser, dither: Grip, shade: Blend, fill: PaintBucket, picker: Pipette,
    line: Slash, rect: Square, ellipse: Circle, select: Scan, lasso: Lasso, wand: WandSparkles, move: Move, hand: Hand, metadata: Crosshair,
  };
  const paletteItems: UiCommandPaletteItem[] = useMemo(() => {
    if (!paletteOpen) return [];
    const items: UiCommandPaletteItem[] = [];
    if (paletteOpen === "commands") {
      for (const [category, menuItems] of menus) {
        for (let index = 0; index < menuItems.length; index++) {
          const entry = menuItems[index];
          if (!entry || !entry.action) continue;
          items.push({
            kind: "command", id: `menu:${category}:${index}:${entry.text}`,
            category,
            title: entry.text,
            keywords: entry.action === keys.macroLibrary ? "动作宏 宏编辑器 action macros" : undefined,
            icon: entry.icon,
            shortcut: entry.keys,
            checked: entry.checked,
            disabled: entry.disabled,
            run: entry.action,
          });
        }
      }
      if (runtime) for (const group of groups) {
        for (const action of group.actions) {
          const review = writesFiles(action);
          items.push({
            kind: "macro", id: "macro:" + group.key + ":" + action.name, icon: review ? Download : Play,
            title: action.name + (review ? label(" · 确认导出…", " · Review export…") : ""),
            category: group.name, keywords: "动作宏 自动化 扩展 macro action " + group.name, disabled: noDoc,
            run: () => quickMacro(action),
          });
        }
      }
      const toolCategory = t("palette.category.tools");
      for (const toolId of allTools()) {
        const unavailable = noDoc || (toolId === "stamp" && !stamp);
        items.push({
          kind: "tool", id: `tool:${toolId}`,
          category: toolCategory,
          title: toolName(toolId),
          icon: toolPaletteIcons[toolFamily(toolId)] ?? Pencil,
          shortcut: shortcut(("tool." + toolId) as ShortcutId) || undefined,
          keywords: toolSearchKeywords(toolId),
          checked: tool === toolId,
          disabled: unavailable,
          run: () => keys.selectTool(toolId),
        });
      }
    } else if (doc) {
      for (const target of navigationItems(doc, editor?.timelineTag ?? null, settings.locale)) {
        items.push({ ...target,
          icon: target.kind === "layer" ? Layers : target.kind === "tag" ? Tag : target.annotated ? Bookmark : Film,
          preview: { doc, frame: target.index, variant, cache: frameCache, source: thumbnailSource, target },
          run: () => locate(target),
        });
      }
    }
    const openPaths = new Set<string>();
    for (const item of state.tabs) {
      if (item.path) openPaths.add(pathKey(item.path));
      const name = tabTitle(item);
      items.push({
        kind: "project", id: "tab:" + item.id, category: t("palette.category.tabs"),
        title: name, icon: FileImage, keywords: item.path ?? undefined,
        detail: item.path ?? label("未保存", "Unsaved"), checked: item.id === tabId,
        preview: { doc: item.doc, frame: item.activeFrame },
        run: () => switchDocument(item.id),
      });
    }
    if (runtime) for (const { path } of settings.recentFiles) {
      const key = pathKey(path);
      if (openPaths.has(key)) continue;
      openPaths.add(key);
      items.push({ kind: "project", id: "recent:" + key, category: label("最近打开", "Recent"),
        title: basename(path), detail: path, keywords: path, icon: Clock, run: () => { void openFile(path).catch(fail); } });
    }
    return items;
  }, [paletteOpen, menus, noDoc, stamp, tool, state.tabs, tabId, groups, settings.locale, settings.recentFiles,
    doc, editor?.timelineTag, variant, frameCache, thumbnailSource]);

  const viewOptions = [
    { icon: Sparkles, quick: !!lastAgentEdit, text: label("Agent 作画前后对比", "Compare Agent edits"), disabled: !lastAgentEdit, action: () => showModal({ kind: "agentCompare" }) },
    { icon: Scan, quick: true, text: label("作品检查与用色分析", "Artwork inspection and color usage"), checked: modal?.kind === "artCheck", action: () => showModal({ kind: "artCheck" }) },
    { icon: FlipHorizontal2, quick: true, text: label("多轴对称", "Symmetry"), checked: Boolean(editor && editor.symmetry.mode !== "none"), children: symmetryMenu },
    { icon: Ruler, text: label("标尺参考线（可从标尺边缘直接拖出）", "Ruler guides (drag from rulers)"),
      checked: Boolean(editor?.guides.visible && editor.guides.items.length > 0), children: guidesMenu },
    { icon: Grid3X3, quick: true, text: shortcutTitle(label("像素网格", "Pixel grid"), "grid"), checked: editor?.grid, action: keys.grid },
    { icon: Grid2X2, text: shortcutTitle(label("瓦片网格", "Tile grid"), "tileGrid"), checked: doc?.tileConfig.showGrid, action: toggleTileGrid },
    { icon: Repeat2, text: shortcutTitle(label("3×3 平铺", "3×3 tile wrap"), "wrap"),
      checked: Boolean(doc?.tileConfig.wrapX || doc?.tileConfig.wrapY), action: toggleWrap },
    { icon: GitCompareArrows, text: label("帧差异高亮检查（对比上一帧）", "Frame diff highlight (vs previous frame)"),
      checked: Boolean(editor?.frameDiff), disabled: (doc?.frames.length ?? 0) < 2,
      action: () => { if (editor) patchEditor({ frameDiff: !editor.frameDiff }); } },
    { icon: PictureInPicture2, quick: true, text: label("悬浮参考图板", "Floating reference board"), checked: refBoardOpen,
      disabled: false, action: () => setRefBoardOpen((open) => !open) },
    { icon: Contrast, text: shortcutTitle(t("view.valueCheck"), "valueCheck"), checked: active?.valueCheck, action: keys.valueCheck },
    { icon: Columns2, quick: true, text: shortcutTitle(t("view.split"), "split"), checked: active?.splitView.enabled, action: keys.split },
    { icon: Sun, text: label("2D 光照预览", "2D lighting preview"), checked: Boolean(editor?.pbr?.previewLighting), action: toggleLight },
  ].map(item => ({ ...item, disabled: item.disabled ?? noDoc }));
  const shellClassName = "shell"
    + (windowFocused ? "" : " is-unfocused")
    + (windowFullscreen ? " is-fullscreen" : "")
    + (runtime && platform === "macos" ? " is-macos" : "");

  return <>
    <div className={shellClassName} style={layoutControls.style} inert={nativeDialog} aria-busy={nativeDialog} data-checker={settings.themeChecker}>
      <TitleBar
        runtime={runtime}
        platform={platform}
        focused={windowFocused}
        maximized={windowMaximized}
        fullscreen={windowFullscreen}
        focusMode={focus}
        menus={menus}
        welcomeRef={welcomeButton}
        onShowWelcome={showWelcome}
        onShowMenu={showMenu}
        onHoverMenu={hoverMenu}
        onOpenCommandPalette={keys.commandPalette}
        onExitFocus={() => setFocus(false)}
        canUndo={Boolean(active?.history.undoDepth)}
        canRedo={Boolean(active?.history.redoDepth)}
        historyOpen={Boolean(historyAnchor)}
        hubOpen={hubOpen}
        syncMode={syncMode}
        syncTitle={syncTitle}
        canSync={Boolean(hasProfiles && !currentSync?.running)}
        noDoc={noDoc}
        resolvedTheme={resolvedTheme}
        appVersion={installInfo?.currentVersion ?? __APP_VERSION__}
        hasUpdate={updateState.kind === "available" || updateState.kind === "downloading" || updateState.kind === "installing"}
        updateVersion={updateState.kind === "available" || updateState.kind === "downloading" || updateState.kind === "installing" ? updateState.version : undefined}
        shortcutTitle={shortcutTitle}
        commandShortcut={shortcut("commandPalette")}
        focusShortcut={shortcut("focus")}
        overlayBlocked={Boolean(menu || modal || macro || historyAnchor || paletteOpen || nativeDialog || splashOpen || tourOpen)}
        onUndo={keys.undo}
        onRedo={keys.redo}
        onToggleHistory={(anchor) => {
          setMenu(null);
          settle();
          setHistoryAnchor(historyAnchor ? null : anchor);
        }}
        onToggleTheme={(anchor) => toggleAppearance(anchor)}
        onOpenUpdate={openUpdateDialog}
        onToggleHub={keys.projectHub}
        agentCount={agent.drawings.size} agentReadOnly={agentReadOnly}
        onOpenAgent={() => showModal({ kind: "agentConnect" })}
        onSync={requestSync}
        onExport={keys.export}
        onMinimize={handleWindowMinimize}
        onToggleMaximize={handleWindowToggleMaximize}
        onClose={handleWindowClose}
      />
      <div className={"workspace" + (focus || noDoc || !sidebarOpen ? " focus-mode" : "")}>
        {hubMounted && <div
          className="hub-overlay"
          data-open={hubVisible ? "true" : "false"}
          inert={!hubOpen || undefined}
          aria-hidden={!hubOpen}
        >
          <div
            className="hub-backdrop"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.preventDefault();
              setHubOpen(false);
            }}
          />
          <div className="hub-dock">
            <Suspense fallback={<div className="pp-hub-loading" role="status">{label("正在加载…", "Loading…")}</div>}>
              <LazyProjectHub open={hubOpen} rootDir={hub.root} assets={hub.assets} query={hub.query} activePath={active?.path}
                activity={hub.activity} message={hub.message} error={hub.error}
                onQueryChange={(query) => setHub((current) => ({ ...current, query }))}
                onOpenDirectory={() => void chooseProject().catch((error) => setHub((current) => ({ ...current, error: errorMessage(error) })))}
                onRefresh={() => { if (hub.root) void scanProject(hub.root); }}
                dirtyPaths={state.tabs.flatMap((item) => item.path && (isTabDirty(item) ||
                  item.id === state.activeTabId && (floating || draft || documentDraft)) ? [item.path] : [])}
                onUseCurrentFolder={() => { const root = parentDirectory(active?.path); if (root) void scanProject(root); }}
                onSync={syncProject}
                onOpenProject={(path) => { void openFile(path).then(() => setHubOpen(false)).catch(fail); }}
                onLintCurrent={doc ? (rules) => lintDocument(doc, rules, active?.path ?? doc.name, synced) : undefined}
                onLintWorkspace={runtime && hub.root ? (rules) => bridge.validateWorkspace(hub.root!, rules) : undefined}
                onJumpViolation={(targetPath, violation) => {
                  const jumpInCurrent = () => {
                    if (violation.frame !== undefined) changeCell(violation.frame, violation.layerId);
                    if (violation.hitboxId) {
                      pickTool("metadata");
                      patchEditor({ annotationId: violation.hitboxId, annotationsVisible: true });
                    }
                    setHubOpen(false);
                  };
                  if (active && (targetPath === active.path || targetPath === doc?.name)) {
                    jumpInCurrent();
                  } else if (runtime) {
                    void openFile(targetPath).then(() => {
                      if (violation.frame !== undefined) changeCell(violation.frame, violation.layerId);
                      setHubOpen(false);
                    }).catch(fail);
                  }
                }}
                onClose={() => setHubOpen(false)} locale={settings.locale} />
            </Suspense>
          </div>
        </div>}
        <ToolRail tool={tool} fg={materialColor ? formatColor(packRgba(...materialColor)) : fg} bg={bg}
          select={keys.selectTool} swap={swapColors} disabled={noDoc} shortcut={shortcut} showMenu={showMenu}
          color={(secondary) => showModal({ kind: "color", target: secondary ? "bg" : "fg" })} />
        <main className={"editor" + (focus ? " editor-focus" : "") + (noDoc ? " editor-empty" : "")}>
          <div className="docbar" data-dragging-tab={tabGhost ? "true" : undefined}>
            <div className="doc-tabs" role="tablist" aria-label={label("工程标签", "Project tabs")} ref={strip} onWheel={scrollToolbar}
              data-sortable={state.tabs.length > 1 ? "true" : undefined} onClickCapture={guardTabClick}>
              {state.tabs.map((item, index) => {
                const selected = item.id === tabId;
                const title = tabTitle(item);
                const isDraggedSource = tabGhost?.id === item.id;
                const shiftX = tabGhost && !tabGhost.outside && tabDrop !== null
                  ? computeReorderShift(tabGhost.metrics, tabGhost.from, tabDrop.slot, index, 4)
                  : 0;
                const tabStyle: CSSProperties | undefined = tabGhost
                  ? { transform: isDraggedSource ? `translate3d(${shiftX}px, 0, 0) scale(0.96)` : `translate3d(${shiftX}px, 0, 0)` }
                  : undefined;
                return <div key={item.id} className={"doc-tab" + (selected ? " current" : "")}
                  style={tabStyle}
                  data-agent-drawing={agent.drawings.has(item.id) || undefined}
                  data-agent-assigned={agent.assigned === item.id || undefined}
                  data-dragging={isDraggedSource ? "true" : undefined}
                  data-shift={shiftX ? (shiftX < 0 ? "left" : "right") : undefined}
                  onPointerDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    showMenu({ x: event.clientX, y: event.clientY }, tabMenu(item));
                  }}
                  onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); requestClose(item.id); } }}>
                  <button type="button" className="doc-name" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
                    data-tip={tabGhost ? undefined : (item.path ?? title)}
                    onKeyDown={event => {
                      if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
                      const count = state.tabs.length;
                      const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
                        : event.key === "ArrowLeft" ? (index + count - 1) % count
                        : event.key === "ArrowRight" ? (index + 1) % count : -1;
                      if (next < 0) return;
                      event.preventDefault();
                      if (next !== index) {
                        switchDocument(state.tabs[next].id);
                        strip.current?.querySelectorAll<HTMLButtonElement>(".doc-name")[next]?.focus({ preventScroll: true });
                      }
                    }}
                    onPointerDown={(event) => startTabDrag(event, item, index, title)}
                    onClick={() => switchDocument(item.id)}>
                    {item.diskConflict && <AlertTriangle size={13} className="doc-conflict" aria-label={label("磁盘版本已变化", "Changed on disk")} />}
                    {isTabDirty(item) && <i className="doc-dirty" aria-label={label("有未保存更改", "Unsaved changes")} />}
                    <span>{title}</span>
                    <DrawingBadge job={agent.drawings.get(item.id)} assigned={agent.assigned === item.id} unseen={agent.unseen.has(item.id)} />
                  </button>
                  <IconButton icon={X} title={label("关闭 ", "Close ") + title} className="doc-close" click={() => requestClose(item.id)} />
                </div>;
              })}
              {tabDrop !== null && tabGhost && !tabGhost.outside
                && tabDrop.slot !== tabGhost.from && tabDrop.slot !== tabGhost.from + 1 && (
                <div className="doc-tab-insertion" style={{ left: tabDrop.x }} aria-hidden="true" />
              )}
            </div>
            {tabGhost && createPortal(
              <div
                ref={tabGhostRef}
                className={"doc-tab-drag-ghost" + (tabGhost.outside ? " is-outside" : "")}
                aria-hidden="true"
                style={{
                  width: tabGhost.width,
                  height: tabGhost.height,
                  transform: `translate3d(${Math.round((tabDragRef.current?.x ?? tabGhost.x) - tabGhost.offsetX)}px, ${Math.round((tabDragRef.current?.y ?? tabGhost.y) - tabGhost.offsetY)}px, 0)`,
                }}
              >
                <div className="doc-tab-drag-ghost-card">
                  {tabGhost.dirty && <i className="doc-dirty" />}
                  <span>{tabGhost.title}</span>
                </div>
              </div>,
              document.body,
            )}
            {state.tabs.length > 1 && <IconButton icon={ChevronDown} className="tab-list-button"
              title={label("所有打开的工程", "All open projects")} click={event => showMenu(event.currentTarget, projectList())} />}
            <IconButton icon={Plus} title={shortcutTitle(label("新建标签", "New tab"), "new")} className="tab-add" click={keys.new} />
            <div className="canvas-actions">
              {drawing && <DrawingActions job={drawing} onKeep={() => {
                if (drawing.kind === "stream") keepAgentStream(tabId, drawing.streamId);
              }} />}
              {doc && !drawing && <span className="mono doc-dimensions">{doc.width}×{doc.height}</span>}
              <div className="canvas-action-list">
                {viewOptions.filter(item => item.quick).map(({ text, icon, checked, disabled, children, action }) =>
                  <IconButton key={text} icon={icon} title={text} active={checked} disabled={disabled}
                    click={children ? event => showMenu(event.currentTarget, children) : action} />)}
              </div>
              <IconButton className="canvas-more" icon={Ellipsis} active={viewOptions.some(item => !item.quick && item.checked)} title={label("画布选项", "Canvas options")}
                click={event => showMenu(event.currentTarget, viewOptions)} />
              {!focus && !noDoc && <IconButton icon={PanelRight} title={label("显示或隐藏检查器", "Toggle inspector")}
                active={sidebarOpen} click={() => setSidebarOpen(open => !open)} />}
              <IconButton icon={Focus} title={shortcutTitle(label("专注模式", "Focus mode"), "focus")} active={focus} click={keys.focus} />
            </div>
          </div>
          {active && doc && editor ? <>
            <div className="stage-shell">
              <div className={"drawing-layout" + (active.splitView.enabled ? " has-split" : "")}
                style={{ "--split": (1 - active.splitView.ratio) * 100 + "%" } as CSSProperties}>
              <PanelBoundary key={"canvas-" + tabId} name={label("画布", "Canvas")} onError={() => setPlaying(false)}>
              <Drawing key={"drawing-" + tabId} ref={view} agentJob={drawing} referenceImages={refImages} doc={doc} frame={frame} layer={layer} target={target}
                viewport={active.viewport} onViewport={(viewport) => patchTab(tabId, (tab) => ({ ...tab, viewport }))}
                onZoom={setZoom} pixels={displayPixels} patch={recolorPreview ? undefined : rendered.patch}
                sample={rendered.diffuse} variantId={variant} picker={colorPrefs.picker}
                material={material} materialColor={materialColor} lit={lit} pbr={editor.pbr}
                onPbr={(pbr) => patchEditor({ pbr })} valueCheck={active.valueCheck}
                tool={tool} fg={fg} bg={bg} brush={brush} eraserBrush={brushLibrary.tools.eraser ?? initialBrush}
                onTolerance={(tolerance, source) => patchBrush({ tolerance }, source)}
                onBrushSize={(size, tool) => patchBrush(tool === "spray" || tool === "jumble" ? { sprayRadius: size } : { width: size }, tool)}
                grid={editor.grid} checker={canvasChecker} space={space}
                symmetry={editor.symmetry} onSymmetry={(symmetry) => patchEditor({ symmetry })}
                guides={editor.guides} onGuides={(guides) => patchEditor({ guides })}
                rightClickAction={resolveRightClickAction(settings.rightClickAction)}
                controlBarDock={resolveControlBarPosition(settings.controlBarPosition)}
                frameDiff={frameDiffData?.overlay ?? null}
                tile={editor.tile} frameCache={frameCache} onion={editor.onionEnabled !== onionHeld ? editor.onion : null}
                playing={playing} selection={selection} floating={floating} onPause={() => setPlaying(false)}
                move={move} onBeginMove={beginLayerMove} onMove={commitLayerMove} onMoveError={fail}
                onColor={pickColor} onHover={updateHover} onSelect={setSelection} onDraft={setDraft}
                onPaint={(target, pixels, dirty, color) => commitPaint(target, pixels, tabId, dirty, color)}
                stamp={stamp} tiles={editor.tiles} onTiles={(tiles) => patchEditor({ tiles })} onDocumentDraft={setDocumentDraft}
                onTilePaint={(next) => editDocument(() => next, tabId, label("绘制瓦片", "Paint tiles"))} onText={placeText} onError={fail}
                selectionOptions={selectionOptions} onBeginFloat={(copy) => beginFloat(false, copy)} onFloat={setFloat} onDropFloat={dropFloat}
                onReferencePreview={setReferenceDraft} onReferenceMove={(id, x, y) => editDocument((doc) => updateReferenceLayer(doc, id, { x, y }))}
                overlay={{ mode: editor.annotation, name: editor.annotationName, hold: editor.hold, hiddenIds: editor.hidden,
                  visible: editor.annotationsVisible, selectedId: editor.annotationId, projectPath: active.path,
                  playheadMs: frameTimes[frame],
                  motionPath: motionTarget ? { nodes: motionNodes,
                    onMove: (node) => editDocument((doc) => moveMotionNode(doc, motionTarget, node), tabId, label("移动轨迹节点", "Move motion node")) } : undefined,
                  onMetadataChange: changeMetadata, onSelectAnnotation: (annotationId) => patchEditor({ annotationId }) }} />
              {compared && <div className="snapshot-view" onPointerDown={() => setComparingSlot(null)}>
                <Artwork width={compared.width} height={compared.height} pixels={compared.pixels}
                  className={active.valueCheck ? "value-check-art" : undefined} label={label("历史快照", "History snapshot")} maxSide={500} />
              </div>}
              {active.splitView.enabled && <>
                <div className="split-divider" role="separator" aria-orientation="vertical" tabIndex={0}
                  aria-label={label("调整分屏比例", "Resize split view")}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                    event.preventDefault(); event.stopPropagation();
                    changeSplit({ ...active.splitView, ratio: clamp(active.splitView.ratio + (event.key === "ArrowLeft" ? -0.05 : 0.05), 0.28, 0.72) });
                  }}
                  onPointerDown={(event) => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
                    changeSplit({ ...active.splitView, ratio: clamp((event.clientX - bounds.left) / bounds.width, 0.28, 0.72) });
                  }} />
                <Suspense fallback={null}>
                  <LazySplitViewport pixels={compared?.width === doc.width && compared.height === doc.height ? compared.pixels : rendered.diffuse}
                    width={doc.width} height={doc.height} pbrPixels={lit} view={active.splitView} onViewChange={changeSplit} locale={settings.locale} />
                </Suspense>
              </>}
              </PanelBoundary>
              </div>
              <ToolControls tool={tool} library={brushLibrary} setLibrary={setBrushLibrary}
                picker={colorPrefs.picker} changePicker={(patch) => setColorPrefs((old) => ({ ...old, picker: { ...old.picker, ...patch } }))}
                move={move} setMove={setMove} moveCount={picked.ids.length} frameCount={frameRange.length} brush={brush} changeBrush={patchBrush} customPattern={() => showModal({ kind: "dither" })}
                editRamp={() => showModal({ kind: "ramp" })} selection={selection} floating={floating} transform={transform}
                selectionOptions={selectionOptions} changeSelection={(patch) => setSelectionOptions((prev) => ({ ...prev, ...patch }))}
                onTool={pickTool} onManageBrushes={() => showModal({ kind: "brushes" })} onCaptureBrush={captureStamp}
                onText={() => showModal({ kind: "pixelText" })} hasStamp={Boolean(stamp)} shortcut={shortcut}
                mode={editor.annotation} annotationName={editor.annotationName} hold={editor.hold} onMode={selectAnnotationMode}
                onName={(annotationName) => patchEditor({ annotationName })} onHold={(hold) => patchEditor({ hold })}
                zoom={zoom} view={canvasActions} showMenu={showMenu}
                dock={resolveControlBarPosition(settings.controlBarPosition)} />
              {refBoardOpen && (
                <Suspense fallback={null}>
                  <LazyReferenceBoard open={refBoardOpen} onClose={() => setRefBoardOpen(false)} onPickColor={pickColor} />
                </Suspense>
              )}
            </div>
            {!focus && <div className="timeline-host" ref={timelineHost} onPointerDownCapture={settle} onFocusCapture={settle}>
              <PanelBoundary key={"frames-" + tabId} name={label("时间轴", "Timeline")} onError={() => setPlaying(false)}>
              <Suspense fallback={<div className="timeline-placeholder" style={{ height: timelineHeight }} />}>
              {paintReady ? <LazyTimeline key={"timeline-" + tabId} doc={doc} frameIndex={frame} activeLayerId={doc.layers[layer].id}
              playing={playing} selectedTagId={editor.timelineTag} onionEnabled={editor.onionEnabled !== onionHeld} onionSettings={editor.onion} onionHoldKey={shortcut("holdOnion")} projectPath={active.path}
              onFrameRange={updateFrameRange} onSelect={changeCell} onDocumentChange={(next, title) => { settle(); setPlaying(false); editDocument(() => next, tabId, title); }}
              onPlayingChange={(value) => { settle(); setPlaying(value); }}
              onSelectedTagChange={(timelineTag) => patchEditor({ timelineTag, previewLoop: undefined })}
              loop={previewLoop} onLoopChange={previewLoop => patchEditor({ previewLoop })}
              speed={editor.previewRate ?? 1} onSpeedChange={previewRate => patchEditor({ previewRate })}
              zoom={editor.timelineZoom ?? 1} onZoomChange={timelineZoom => patchEditor({ timelineZoom })}
              collapsed={layout.collapseTimeline} onCollapseChange={(collapseTimeline) => adjust({ collapseTimeline })}
              dropped={droppedFrames}
              onOnionChange={(onionEnabled, onion) => patchEditor({ onionEnabled: onionEnabled !== onionHeld, onion })}
              renderThumbnail={(index) => <FrameThumbnail doc={rawDoc!} index={index} variantId={variant}
                source={thumbnailSource} cache={frameCache} />} height={timelineHeight} onHeightChange={(timeline) => adjust({ timeline })} />
                : <div className="timeline-placeholder" style={{ height: timelineHeight }} />}
              </Suspense>
              </PanelBoundary>
            </div>}
          </> : <Suspense fallback={null}><ProjectHome
            recentFiles={settings.recentFiles}
            runtime={runtime}
            shortcut={shortcut}
            onNew={() => keys.new()}
            onOpen={() => keys.open()}
            onOpenRecent={(path) => { void openFile(path).catch(fail); }}
            onRecentActions={showRecentActions}
            onSample={openSample}
            onError={fail}
            liveDemo={runtime && !agentReadOnly}
            onTemplate={createTemplate}
          /></Suspense>}
        </main>
        {!focus && sidebarOpen && doc && editor && active && <PanelBoundary key={"inspector-" + tabId} name={label("属性", "Inspector")} onError={() => setPlaying(false)}>
          <Inspector key={tabId} layout={layout} adjust={adjust} moveTool={() => pickTool("move")} doc={doc} frame={frame} layer={layer} pixels={rendered.diffuse}
          agentJob={drawing} blankPreview={rendered.diffuse === blank} frameCache={frameCache}
          valueCheck={active.valueCheck} themeChecker={settings.themeChecker} shortcut={shortcut}
          locale={settings.locale} paintReady={paintReady} recentColors={colorPrefs.recent}
          favorites={colorPrefs.favorites} favorite={(hex) => setColorPrefs((old) => ({ ...old, favorites: toggleFavorite(old.favorites, hex) }))}
          addRamp={(colors) => editDocument((doc) => appendUniqueColors(doc, colors), tabId, label("添加色阶", "Add palette ramp"))}
          setGradientRamp={(ramp) => {
            patchBrush({ ramp }, "gradient");
            pickTool("gradient");
            tell(label("已将色阶用于渐变工具", "Applied ramp to the gradient tool"));
          }}
          setShadingRamp={(ramp) => {
            patchBrush({ ramp, shadeMode: "ramp" }, "shade");
            pickTool("shade");
            tell(label("已设为明暗色带并切换至明暗笔", "Applied shading ramp and switched to Shade tool"));
          }}
          openColor={(secondary) => showModal({ kind: "color", target: secondary ? "bg" : "fg" })}
          openFx={(layerId) => showModal({ kind: "liveFx", layerId })}
          onPaperDoll={(change) => {
            editDocument(() => change.doc, tabId, label("纸娃娃换装", "Paper doll outfit"));
            patchEditor({ variant: change.variantId });
          }}
          exportSlots={() => showModal({ kind: "export", slotItems: true })}
          fg={fg} bg={bg} variant={variant} liveRecolor={editor.liveRecolor} tab={editor.inspector}
          selectTab={(inspector) => {
            patchEditor({ inspector });
            if (inspector === "light" && !editor.pbr) void openLighting().catch(fail);
          }} edit={(apply, title) => editDocument(apply, tabId, title)} error={fail} selectLayer={selectLayer}
          selectedIds={picked.ids} layerAction={layerAction}
          setVariant={(variant) => patchEditor({ variant })} setLiveRecolor={(liveRecolor) => patchEditor({ liveRecolor })}
          choose={pickColor} editColor={(index) => showModal({ kind: "color", target: index })} selectColor={selectColor}
          editVariant={(id) => showModal({ kind: "variant", id })} renamingLayer={editor.renamingLayer} locatedLayer={editor.locatedLayer} renameLayer={renameLayer}
          importReference={importReference} solo={soloLayer} showMenu={showMenu} setOpacityDraft={setOpacityDraft}
          engine={{
            hiddenIds: editor.hidden, onSetAnnotationHidden: (id, hidden) => {
              const next = new Set(editor.hidden);
              if (hidden) next.add(id); else next.delete(id);
              patchEditor({ hidden: next });
            },
            selectedId: editor.annotationId, onSelectAnnotation: (annotationId) => patchEditor({ annotationId }),
            overlayVisible: editor.annotationsVisible, onOverlayVisibleChange: (annotationsVisible) => patchEditor({ annotationsVisible }),
            onMetadataChange: changeMetadata, projectPath: active.path,
            onFrameEventsChange: (index, events) =>
              editDocument((doc) => ({ ...doc, frames: doc.frames.map((frame, i) => i === index ? { ...frame, events } : frame) })),
            syncing: currentSync?.running, onManageProfiles: keys.export, onSyncProfiles: requestSync,
            onAutoSyncChange: (id, enabled) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.map((profile) =>
              profile.id === id ? { ...profile, autoSyncOnSave: enabled } : profile) })),
          }}
          tile={<><section className="inspector-card"><div className="grid-shape"><h2><Grid3X3 aria-hidden="true" />{label("网格形态", "Grid shape")}</h2>
            <SegmentedControl size="xs" ariaLabel={label("网格形态", "Grid shape")} value={doc.tileConfig.gridKind ?? "orthogonal"}
              options={[
                { value: "orthogonal", label: label("正交", "Ortho") },
                { value: "isometric", label: label("2:1 等距", "2:1 Iso") },
              ]}
              onChange={(val) => {
                const iso = val === "isometric";
                editDocument((doc) => ({ ...doc, tileConfig: { ...doc.tileConfig, showGrid: true,
                  gridKind: iso ? "isometric" : "orthogonal",
                  gridW: iso && !doc.tileConfig.gridKind && doc.tileConfig.gridW === 16 ? 32 : doc.tileConfig.gridW } }),
                tabId, label("网格形态", "Grid shape"));
              }} />
          </div></section>
          <LazyTiles width={doc.width} height={doc.height} pixels={rendered.diffuse} tileConfig={doc.tileConfig}
            view={editor.tile} onViewChange={(tile) => patchEditor({ tile })}
            onTileConfigChange={(tileConfig) => editDocument((doc) => ({ ...doc, tileConfig }), tabId, label("瓦片网格设置", "Tile grid settings"))}
            onCreateTemplate={({ doc }) => addDocument(doc, null, true)}
            nativeTiles={{ doc, view: editor.tiles, onViewChange: (tiles) => patchEditor({ tiles }),
              onDocumentChange: (next, title) => editDocument(() => next, tabId, title) }} /></>}
          lighting={editor.pbr ? <LazyPbr doc={doc} pixels={rendered.diffuse} frame={materialFrame ?? undefined}
            view={editor.pbr} onViewChange={(pbr) => {
              if (pbr.channel !== editor.pbr?.channel) settle();
              patchEditor({ pbr });
            }} onDocumentChange={(next, title) => editDocument(() => next, tabId, title)} />
            : <p role="status" className="panel-loading">{label("正在加载…", "Loading…")}</p>} />
        </PanelBoundary>}
      </div>
      <footer className={"status" + (focus || noDoc || !sidebarOpen ? " focus-mode" : "")}>
        <div className="status-cell status-save">
          <span
            className={"save-status" + (dirty && !draftSaved ? " dirty" : "")}
            data-tip={savedStrokes ? label("Agent 草稿已保存到本地，Ctrl+S 可另存进度副本", "Agent draft saved locally. Ctrl+S saves a copy.")
              : draftSaved ? label("已保留本地恢复副本，Ctrl+S 保存工程", "Recovery copy saved locally. Ctrl+S saves the project.") : active?.path
              ?? (dirty
                ? label("有未保存的更改", "Unsaved changes")
                : active
                  ? label("新建草稿 · 尚未保存到本地", "New draft · Not saved to disk yet")
                  : undefined)}
          >
            <span className="status-label">{draftSaved ? label("已暂存", "Draft") : dirty ? label("未保存", "Unsaved")
              : active?.path ? label("已保存", "Saved") : active ? label("草稿", "Draft") : label("就绪", "Ready")}</span>
          </span>
        </div>
        <div className="status-cell status-main">
          <span className={"status-hint" + (notice?.error ? " field-error" : "")}
            role="status" data-tip={notice?.error ? notice.text : drawing?.info.label ?? notice?.text}>{notice?.error ? notice.text : drawing
              ? (drawing.kind === "stream"
                ? (savedStrokes ? label(`草稿已实时保存 · ${savedStrokes} 笔`, `Draft autosaved · ${savedStrokes} strokes`)
                  : label("等待 Agent 落笔", "Waiting for strokes")) + label(" · 可切换标签 · Esc 丢弃", " · Switch tabs freely · Esc discards")
                : drawing.info.label
                  + label(" · 切换标签可继续作画 · Esc 取消", " · Drawing continues across tabs · Esc cancels"))
              : notice?.text ?? (floating
              ? [shortcutTitle(label("落位", "Commit"), "enter"), shortcutTitle(t("common.cancel"), "cancel"),
                label("Shift 锁轴或等比缩放 · Ctrl 拖边斜切 · Alt 暂停吸附", "Shift constrains · Ctrl + edge skews · Alt suspends snapping")].join(" · ")
              : editingOutline ? label("仅移选框 · 拖动或方向键微调 · Shift + 方向键移动 8 px", "Move outline only · Arrows nudge · Shift + arrows move 8 px")
              : selection && !selection.bounds.w ? label("选区为空 · 按 Esc 取消选区", "Empty selection · Esc to deselect")
              : tool === "wand" ? description(tool, editor)
              : isSelectionTool(tool) ? label("Shift 加选 · Alt 减选 · Shift + Alt 交集 · Ctrl 拖动复制 · Ctrl+T 变换", "Shift adds · Alt subtracts · Shift + Alt intersects · Ctrl-drag copies · Ctrl+T transforms")
              : frameDiffData
                ? label(`帧差异检查 · 对比上一帧共 ${frameDiffData.changedCount} 像素变动（青=新增/修改，红=移除）`,
                  `Frame diff · ${frameDiffData.changedCount} pixel(s) changed vs previous (cyan=added/changed, red=removed)`)
                : description(tool, editor, resolveRightClickAction(settings.rightClickAction), brush.shadeDirection))}</span>
        </div>
        <div className="status-cell status-meta">
          <CursorStatus ref={cursorStatus} width={doc?.width ?? 1} pixels={rendered.diffuse} />
          <button type="button" className="language-button" aria-label={t("settings.language")} data-tip={t("settings.language")}
            onClick={() => changeSettings({ ...settingsRef.current, locale: settings.locale === "zh-CN" ? "en-US" : "zh-CN" })}>
            {settings.locale === "zh-CN" ? "中文 / EN" : "EN / 中文"}
          </button>
        </div>
      </footer>
    </div>
    {menu && <Popup menu={menu} close={closeMenu} />}
    <PixelTooltipHost />
    {splashOpen && (
      <StartupSplash
        ready={settingsLoaded && paintReady && settings.fastStartup}
        version={installInfo?.currentVersion ?? __APP_VERSION__}
        onFinish={() => {
          performance.mark("pixelpen:interactive");
          setSplashOpen(false);
          setSplashDone(true);
        }}
      />
    )}
    {tourOpen && (
      <Suspense fallback={null}>
        <LazyOnboardingTour open={tourOpen} locale={settings.locale} onComplete={finishTour} />
      </Suspense>
    )}
    {showConflicts && conflicts.length > 0 && !modal && !macro && (
      <aside className="pp-update-toast" role="status" aria-live="polite">
        <div className="pp-update-toast-head">
          <div className="pp-update-toast-icon"><AlertTriangle size={15} /></div>
          <div className="pp-update-toast-copy">
            <strong>{label("磁盘版本已变化", "Projects changed on disk")} · {conflicts.length}</strong>
            <span>{conflicts.length === 1 ? basename(conflicts[0].path!) : label("多个工程需要核对", "Several files need review")}
              {label("，已保留编辑器中的内容。", " · Your edits are still open.")}</span>
          </div>
          <button type="button" className="pp-update-toast-close" aria-label={t("common.close")}
            onClick={() => setShowConflicts(false)}><X size={13} /></button>
        </div>
        <div className="pp-update-toast-actions">
          <button className="secondary" onClick={() => setShowConflicts(false)}>{label("稍后处理", "Later")}</button>
          <button className="primary" onClick={() => openSaves(active?.diskConflict ? active.id : conflicts[0].id)}>
            {label("核对版本", "Review versions")}
          </button>
        </div>
      </aside>
    )}
    {updateState.kind === "available" && !(showConflicts && conflicts.length) && shouldShowUpdateToast({
      state: updateState,
      dismissedVersion: dismissedUpdateVersion,
      splashOpen,
      tourOpen,
      updateModalOpen: modal?.kind === "update",
    }) && (
      <Suspense fallback={null}>
        <LazyUpdateToast
          version={updateState.version}
          currentVersion={installInfo?.currentVersion ?? updateState.currentVersion}
          locale={settings.locale}
          onView={openUpdateDialog}
          onDismiss={() => setDismissedUpdateVersion(updateState.version)}
        />
      </Suspense>
    )}
    {paletteOpen && <Suspense fallback={null}>
      <LazyCommandPalette key={paletteOpen} mode={paletteOpen} items={paletteItems} locale={settings.locale} bindings={bindings}
        onMode={openPalette} onClose={() => setPaletteOpen(false)} />
    </Suspense>}
    {historyAnchor && active && <Suspense fallback={null}><LazyHistory history={active.history} snapshots={active.historySnapshots} comparingSlot={comparingSlot}
      locale={settings.locale} anchor={historyAnchor} onJump={jumpHistory} onRestorePoints={runtime ? keys.restorePoints : undefined}
      onCompareSnapshot={setComparingSlot} onClose={() => { setHistoryAnchor(null); setComparingSlot(null); }}
      onSaveSnapshot={(slot) => {
        const { width, height } = active.doc;
        updateWorkspace((state) => setTabSnapshot(state, active.id, slot, { width, height, pixels: rendered.diffuse,
          timestamp: Date.now(), label: active.doc.name }));
      }} /></Suspense>}
    <Suspense fallback={<div className="app-overlay-loading" role="status">{label("正在加载…", "Loading…")}</div>}>
      {modal?.kind === "settings" && <LazyShortcutEditor settings={settings} commands={shortcutCommands()} onClose={closeModal}
        onCheckUpdates={() => { setModal(null); void runUpdateCheck(false); }}
        onSettingsChange={(next, options) => changeSettings({ ...next, recentFiles: settingsRef.current.recentFiles }, options)} />}
      {modal?.kind === "agentCompare" && lastAgentEdit && <LazyAgentCompare key={tabId} review={lastAgentEdit} variant={variant} onClose={closeModal} />}
      {modal?.kind === "artCheck" && doc && active && <LazyArtCheck key={tabId} doc={doc} initialFrame={frame} variant={variant} onClose={closeModal}
        onLocate={(index, point) => {
          closeModal();
          changeCell(index);
          const zoom = Math.max(active.viewport.zoom ?? 0, 16);
          patchTab(tabId, item => ({ ...item, viewport: { zoom, pan: {
            x: (doc.width / 2 - point.x - 0.5) * zoom, y: (doc.height / 2 - point.y - 0.5) * zoom,
          } } }));
          tell(`X ${point.x} · Y ${point.y}`);
        }} />}
      {modal?.kind === "license" && <LazyLicenseDialog onOpenRelease={openReleaseLink} onClose={closeModal} />}
      {modal?.kind === "update" && <LazyUpdateDialog locale={settings.locale} installInfo={installInfo} state={updateState}
        onCheck={() => void runUpdateCheck(false)} onInstall={() => void installPendingUpdate()}
        onOpenRelease={openReleaseLink} onClose={closeModal} />}
      {modal?.kind === "saves" && <SaveManager tabs={state.tabs} initialId={modal.focusId ?? tabId} locale={settings.locale}
        save={writeDocument} reload={reloadTabFromDisk} onClose={closeModal} />}
      {modal?.kind === "agentConnect" && <LazyAgentConnect
        drawings={agent.drawings} onReveal={id => { closeModal(); if (id !== tabId) switchDocument(id); }} onStop={id => agent.interrupt(id)}
        onClose={closeModal} onDemo={tryAgentDrawing} active={active} tabs={state.tabs} assigned={agent.assigned} onAssign={agent.assign}
        speed={agent.speed} onChangeSpeed={agent.changeSpeed} readOnly={agentReadOnly}
        onReadOnlyChange={(value) => { agentReadOnlyRef.current = value; setAgentReadOnly(value); if (value) agent.interruptAll(); }}
      />}
      {modal?.kind === "bmfont" && doc && <LazyBmfont doc={doc} onClose={closeModal} onDone={(msg) => tell(msg)} />}
      {modal?.kind === "stylePipeline" && <LazyStylePipeline doc={doc} onClose={closeModal} onDone={(msg) => tell(msg)} />}
      {visualDiff && doc && visualDiff.width === doc.width && visualDiff.height === doc.height && (
        <LazyVisualDiff
          open
          width={doc.width}
          height={doc.height}
          beforeLabel={visualDiff.beforeLabel}
          afterLabel={label(`当前 · 第 ${frame + 1} 帧`, `Current · Frame ${frame + 1}`)}
          beforePixels={visualDiff.beforePixels}
          afterPixels={rendered.diffuse}
          onClose={() => setVisualDiff(null)}
        />
      )}
      {modal?.kind === "motion" && doc && editor && <Dialog title={label("像素动力学", "Pixel motion")} close={closeModal}
        className="motion-dialog" heading={false}>
        <LazyMotion doc={doc} activeFrame={frame} selection={selection}
          tracking={editor.motion} onTrackingChange={(motion) => patchEditor({ motion })} onClose={closeModal}
          onPreview={(preview) => setModal({ kind: "motionPreview", preview })} locale={settings.locale} />
      </Dialog>}
      {macro && <LazyMacro initial={macro} doc={doc} variant={variant} library={macroLibrary} onLibraryChange={storeActions}
        groups={groups} onSaveFile={saveMacroFile} onRunCurrent={runCurrentMacro}
        onChooseFolder={() => chooseDirectory(label("选择动作宏目录", "Choose a macro folder"))}
        onRunFolder={runFolderMacro} onClose={() => setMacro(null)} locale={settings.locale} />}
    {modal?.kind === "new" && <SizeDialog
      defaults={settings.defaultCanvas}
      initialName={uniqueDocumentName(
        t("document.untitled"),
        state.tabs.map(tabTitle),
      )}
      chooseTemplate={createTemplate}
      cancel={closeModal}
      apply={(w, h, name) => {
        setModal(null); addDocument(freshDocument(name, w, h, settings.defaultCanvas.fps), null, true);
      }}
    />}
    {modal?.kind === "resize" && doc && <SizeDialog doc={doc} cancel={closeModal} apply={(w, h, _, anchor) => { resize(w, h, anchor); setModal(null); }} />}
    {modal?.kind === "operation" && modal.operation === "slice" && <SheetSliceDialog
      defaultFps={settings.defaultCanvas.fps}
      cancel={closeModal}
      onImport={(sliced) => {
        setModal(null);
        addDocument(sliced, null, true);
        tell(label("已导入 " + sliced.frames.length + " 帧", "Imported " + sliced.frames.length + " frames"));
      }}
    />}
    {modal?.kind === "operation" && modal.operation !== "slice" && <OperationDialog kind={modal.operation} doc={doc ?? undefined} fg={fg} bg={bg} cancel={closeModal}
      apply={(values) => applyOperation(modal.operation, values)} />}
    {modal?.kind === "keys" && <KeysDialog bindings={bindings} cancel={closeModal} />}
    {modal?.kind === "dither" && <DitherDialog cancel={closeModal} initial={brush.pattern.kind === "custom" ? brush.pattern.matrix : undefined}
      apply={(matrix) => { patchBrush({ pattern: { kind: "custom", matrix } }); setModal(null); }} />}
    {modal?.kind === "ramp" && <TextDialog title={label("明暗色阶", "Color ramp")}
      label={label("从暗到亮的 HEX 色值，以空格分隔", "HEX colors from dark to light, separated by spaces")} value={brush.ramp} allowEmpty
      cancel={closeModal} apply={(ramp) => { patchBrush({ ramp }); setModal(null); }} />}
    {modal?.kind === "color" && (() => {
      const target = modal.target;
      const value = typeof target === "number" ? doc?.paletteVariants.find(({ id }) => id === variant)?.colors[target] ?? doc?.palette[target]
        : target === "fg" ? materialColor ? formatColor(packRgba(...materialColor)) : fg : bg;
      const allowRemap = typeof target === "number" && !variant && Boolean(doc);
      const matchCounts = allowRemap && doc ? {
        project: countPaletteColorPixels(doc, target, { kind: "project" }),
        frame: countPaletteColorPixels(doc, target, { kind: "frame", frameIndex: frame }),
      } : undefined;
      return value && <ColorDialog value={value} title={typeof target === "number" ? label("编辑色块", "Edit swatch") : target === "fg" ? label("编辑前景色", "Edit foreground color") : label("编辑背景色", "Edit background color")}
        submitLabel={label("应用颜色", "Apply color")}
        allowRemap={allowRemap}
        initialRemap={Boolean(editor?.liveRecolor)}
        matchCounts={matchCounts}
        onLivePreview={allowRemap ? (preview) => setRecolorPreview(preview ? { sourceHex: value, targetHex: preview.color } : null) : undefined}
        cancel={() => { setRecolorPreview(null); closeModal(); }}
        apply={(color, remapOptions) => {
          setRecolorPreview(null);
          if (typeof target === "number") paintColor(target, color, remapOptions); else pickColor(color, target === "bg");
          setModal(null);
        }} />;
    })()}
    {modal?.kind === "variant" && doc && <TextDialog title={modal.id ? label("重命名皮肤", "Rename skin") : label("新建皮肤变体", "New palette skin")} label={label("皮肤名称", "Skin name")}
      value={doc.paletteVariants.find(({ id }) => id === modal.id)?.name ?? label("新皮肤", "New skin")} cancel={closeModal} apply={(name) => {
        const id = modal.id ?? crypto.randomUUID();
        editDocument((doc) => upsertPaletteVariant(doc, { id, name,
          colors: doc.paletteVariants.find((skin) => skin.id === id)?.colors ?? doc.palette.slice() }));
        patchEditor({ variant: id }); setModal(null);
      }} />}
    {modal?.kind === "confirm" && <ConfirmDialog title={modal.name} cancel={closeModal} answer={(save) => {
      modal.resolve(save ? "save" : "discard"); setModal(null);
    }} />}
    {modal?.kind === "sprites" && <SpriteLibrary doc={doc} title={title} capture={modal.capture} selection={selection}
      layerIds={picked.ids} frameIds={frameRange} variant={variant} onClose={closeModal} blank={freshDocument}
      onOpen={(project) => { addDocument(project, null, true); closeModal(); }}
      onInsert={(next) => {
        if (!editDocument(() => next, tabId, label("插入素材", "Insert sprite"))) return;
        patchEditor({ inspector: "paint", solo: null, pbr: null });
        closeModal();
        tell(label("素材已放到新图层", "Sprite placed on a new layer"));
      }} />}
    {modal?.kind === "restorePoints" && <RestorePoints doc={doc} tabId={tabId} path={active?.path ?? null}
      pending={recoverySnapshots.length} onRecover={() => showModal({ kind: "recovery" })} onClose={closeModal}
      onCopy={(snapshot) => {
        addDocument(pointCopy(snapshot, label("-副本", "-copy")), null, true);
        setModal(null);
        tell(label("已打开还原点副本，原工程保持不变。", "Opened a copy. The original is unchanged."));
      }} />}
    {modal?.kind === "recovery" && <RecoveryDialog snapshots={recoverySnapshots} cancel={closeModal} resolve={recover} />}
    {modal?.kind === "export" && active && doc && <ExportDialog doc={doc} path={active.path} frame={frame} slotItems={modal.slotItems} cancel={closeModal}
      saveProfile={(profile) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.some(({ id }) => id === profile.id)
        ? doc.exportProfiles.map((item) => item.id === profile.id ? profile : item) : [...doc.exportProfiles, profile] }))}
      deleteProfile={(id) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.filter((profile) => profile.id !== id) }))}
      run={testExport} />}
    {modal?.kind === "liveFx" && doc && <LiveFxDialog initial={doc.layers.find(({ id }) => id === modal.layerId)?.liveFx ?? []}
      cancel={closeModal} apply={(liveFx) => {
        editDocument((doc) => updateLayer(doc, modal.layerId, { liveFx }), tabId, label("实时图层特效", "Live layer effects"));
        setModal(null);
      }} />}
    {modal?.kind === "batch" && doc && <BatchDialog doc={doc} fg={fg} bg={bg} cancel={closeModal}
      apply={(scope, op) => {
        editDocument((doc) => batchTransformCels(doc, scope, op).doc, tabId, label("跨帧批量变换", "Batch cel transform"));
        setModal(null);
      }} />}
    {modal?.kind === "modifySelection" && doc && selection && <SelectionDialog kind={modal.operation} cancel={closeModal}
      apply={(size, placement) => {
        if (modal.operation === "stroke" && target && !target.alphaLock) {
          const edit = strokeSelection(target.pixels, doc.width, doc.height, selection, unpackRgba(parseColor(fg)), size, placement);
          if (edit.dirty) commitPaint(target, edit.pixels, tabId, edit.dirty, fg);
        } else {
          const mask = modal.operation === "expand" ? expandSelection(selection, size)
            : modal.operation === "contract" ? contractSelection(selection, size) : borderSelection(selection, size);
          setSelection(mask && combineSelections(mask, rectangleSelection(fullCanvas(doc), doc.width, doc.height), "intersect"));
        }
        setModal(null);
      }} />}
    {modal?.kind === "brushes" && doc && <BrushDialog brushes={doc.customBrushes ?? []} captured={Boolean(stamp)}
      cancel={closeModal} save={saveStamp} pick={loadStamp} remove={removeStamp} />}
    {(modal?.kind === "pixelText" || modal?.kind === "pixelTextAt") && <PixelTextDialog fg={fg} bg={bg} cancel={closeModal}
      apply={(raster) => {
        setTextStamp(raster);
        setModal(null);
        if (modal.kind === "pixelTextAt") placeText(modal.point, raster);
      }} />}
    {modal?.kind === "pixelate" && <PixelateDialog palette={doc?.palette ?? PALETTE_PRESETS[0].colors} cancel={closeModal}
      apply={(pixels, width, height, name) => {
        const doc = freshDocument(name, width, height, settings.defaultCanvas.fps);
        const id = "cel_" + crypto.randomUUID();
        const layer = doc.layers[0].id;
        setModal(null);
        addDocument({ ...doc, celStore: new Map([[id, pixels]]),
          frames: [{ ...doc.frames[0], cels: { [layer]: id } }] }, null, true);
      }} />}
    {modal?.kind === "motionPreview" && <Dialog title={label("动力学预览", "Motion preview")} close={closeModal}>
      <MotionPreviewContent preview={modal.preview} variant={variant} cancel={() => setModal({ kind: "motion" })} apply={() => {
        editDocument(() => modal.preview.doc, tabId, label("应用动力学", "Apply motion effect"));
        setModal(null);
      }} />
    </Dialog>}
    </Suspense>
  </>;
}

function description(tool: Tool, editor?: EditorView, rightClickAction: RightClickAction = "bg", shade = "lighten") {
  const name = toolName(tool);
  if (editor?.pbr && editor.pbr.channel !== "diffuse") return name + " · " + label("编辑材质", "Editing material");
  if (tool === "bezier") return name + " · " + label("拖出曲线，调整控制点后确认", "Drag a curve, adjust its handles, then confirm");
  if (tool === "text") return name + " · " + label("单击画布放置文字", "Click the canvas to place text");
  if (tool === "pencil") {
    const rightLabel = rightClickAction === "eraser"
      ? label("右键擦除", "Right erase")
      : rightClickAction === "picker"
        ? label("右键吸管", "Right pick")
        : label("右键背景色", "Right background");
    return name + " · " + label(`左键绘制 · ${rightLabel} · Shift 直线 · Alt 取色 · Alt+右拖调笔宽`, `Left draw · ${rightLabel} · Shift line · Alt pick · Alt+right drag size`);
  }
  if (tool === "shade" && shade === "darken") return name + " · " + label("左键压暗 · 右键提亮", "Left darken · Right lighten");
  const hint = hints[tool];
  return hint ? name + " · " + label(...hint) : name;
}

function MotionPreviewContent({ preview, variant, cancel, apply }: {
  preview: MotionPreview; variant: string | null; cancel: () => void; apply: () => void;
}) {
  const { doc, frameIndex } = preview;
  const pixels = useMemo(() => compositeFrame(doc, frameIndex, { forExport: true, variantId: variant }), [doc, frameIndex, variant]);
  return <div className="dialog-form">
    <div className="dialog-art checker checker-slate"><Artwork pixels={pixels} width={doc.width} height={doc.height} maxSide={256} /></div>
    <div className="dialog-footer"><button type="button" className="secondary" onClick={cancel}>{label("返回", "Back")}</button>
      <button type="button" className="primary" onClick={apply}>{label("应用", "Apply")}</button></div>
  </div>;
}

function pixelLabel(pixels: Pixels, width: number, point: Point) {
  const offset = (point.y * width + point.x) * 4;
  if (offset + 3 >= pixels.length) return "";
  return formatColor(packRgba(pixels[offset], pixels[offset + 1], pixels[offset + 2], pixels[offset + 3]));
}
