import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm as confirmDialog, open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { Update } from "@tauri-apps/plugin-updater";
import {
  Activity, AlertTriangle, ArrowDownToLine, Blend, Brush, Bookmark, Check, ChevronDown, Clipboard, Clock, Columns2, Contrast, Copy, CornerDownRight, Cpu, Crop,
  Download, Ellipsis, Eye, FileImage, FilePlus2, FileText, Film, FlipHorizontal2, Footprints, FlipVertical2, Focus, Folder, FolderOpen,
  Gamepad2, GitCompareArrows, Grid2X2, Grid3X3, History, Image, Keyboard, Layers, LoaderCircle, Maximize2, Merge, Moon, Move, Music,
  Palette, PanelLeftOpen, PanelRight, PictureInPicture2, Pin, Play, Plus, SkipForward, Redo2, RefreshCw, Repeat2, RotateCcw, RotateCw,
  Ruler, Save, Scan, Scissors, Search, Settings as SettingsIcon, SlidersHorizontal, Sparkles, Square, Stamp, Sun, Tag, Trash2, Type, Undo2,
  Wand2, WandSparkles, X,
} from "lucide-react";
import { agentHandoff, DrawingActions, DrawingBadge, useAgentDrawings, useAgentFrame } from "./components/AgentDrawing";
import type { DrawingAction } from "./components/AgentDrawing";
import { canSaveAgentProject, resolveAgentTarget, validateStream } from "./core/agentDrawing";
import { reuseMacroResult } from "./core/macroResult";
import type { AgentDrawing, StreamDrawing, StreamSave } from "./core/agentDrawing";
import { Drawing, usePbrPixels } from "./Drawing";
import type { FloatingEdit, PaintTarget, PointerAction, StrokeDraft, ViewActions } from "./Drawing";
import { changeToolBrush, initialBrush, readBrushLibrary } from "./core/drawing/brushPresets";
import type { BrushSettings } from "./core/drawing/brushPresets";
import { toolContext } from "./core/drawing/toolContext";
import { applyLayerAction, layerOrder, pickLayers } from "./core/layers/multi";
import type { LayerAction, LayerSelection } from "./core/layers/multi";
import { layerCommandState, layerListView, unlistedLayerCount } from "./core/layers/layerList";
import type { LayerCommand, LayerListState } from "./core/layers/layerList";
import { defaultMove, hitLayers, movableLayers, movePixels } from "./core/layers/move";
import type { MoveOptions } from "./core/layers/move";
import { Inspector, ToolControls, toolIcons, ToolRail } from "./Panels";
import { layoutMenu, useWorkspaceLayout } from "./components/WorkspaceLayout";
import { useCanvasLayout } from "./components/useCanvasLayout";
import { inspectorPage } from "./core/inspector";
import type { InspectorChoice, InspectorTab, InspectorPositions } from "./core/inspector";
import { createPbrLightingView } from "./core/pbr/lightingView";
import type { OneOffExport, PixelTextDraft, SelectionOperation } from "./Dialogs";
import { applyRasterFilter, filterAccess, filteredCels } from "./core/fx/rasterJob";
import { runRasterJob } from "./core/fx/rasterRunner";
import type { FilterKind, OperationKind, OperationValues, RasterJob } from "./core/fx/rasterJob";
import { Dialog, IconButton, label, Popup, scrollToolbar, syncProfilesLabel, templateOptions } from "./ui";
import type { MenuItem, MenuState, OpenMenu, TemplateKind } from "./ui";
import { TitleBar } from "./components/TitleBar";
import { confirmationEvents } from "./components/confirmation";
import { OverlayBoundary, PanelBoundary, retryableLazy as lazy } from "./components/PanelBoundary";
import { readSession, restoreView, scheduleRecovery, SESSION_KEY, sessionTab, sessionTabs } from "./core/session";
import type { SessionTab } from "./core/session";
import { pointCopy, recoveryItems, sessionWithPending } from "./core/restorePoints";
import { StartupSplash } from "./components/StartupSplash";
import { menuAliases, menuCommandLeaves, uniqueMenuCommands } from "./core/commandPalette";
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
import { allTools, cycleTool, installShortcuts, isSelectionTool, mergeShortcuts, resolveTool, shortcutCommands, shortcutLabel, shortcutSearchNames, toolFamily, toolName, toolSearchKeywords } from "./shortcuts";
import type { ShortcutActions, ShortcutId, Tool, ToolFamily } from "./shortcuts";
import type { PbrLightingView, TileLightView } from "./components/TileLightPanel";
import type { AnnotationMode } from "./components/MetadataOverlay";
import { actionGroups, macroKey, MACRO_FILE_SUFFIX, previewAction, readMacroLibrary, writesFiles } from "./core/macros";
import type { FolderMacroOutcome, FolderMacroReport, MacroLibrary } from "./core/macros";
import { validateFootCheck, type FootCheck } from "./core/motion/footContact";
import type { TemporaryAudio } from "./components/Timeline/AudioTrack";
import type { MotionPreview } from "./components/MotionPanel";
import { selectTileset, tilePaletteForDocument } from "./core/tiles/palette";
import type { TilemapPaletteView } from "./core/tiles/palette";
import * as bridge from "./core/bridge";
import { runImportQueue } from "./core/fileImportQueue";
import { sampleNames } from "./core/sampleNames";
import type { InstallInfo, RecoverySnapshot, SampleKind } from "./core/bridge";
import { adjacentTab, canBatchSave, cleanNeighbors, createWorkspace, openTab, closeTab, switchTab, reorderTab, uniqueDocumentName, markDirty, markSaved, isTabDirty, setTabSnapshot, setTabView } from "./core/workspace";
import type { DocTab, SplitView, WorkspaceState } from "./core/workspace";
import { applyCommand, captureCelPatch, documentDiff } from "./core/history";
import type { HistorySnapshotSlot } from "./core/history";
import { createFrameCache, createFramePool } from "./core/frameCache";
import { compositeFrame, prepareStrokeComposite } from "./core/compositor";
import type { StrokeComposite, StrokeCompositor } from "./core/compositor";
import { defaultMetadata, defaultTileConfig, getMaterialMaps, materialMapsFromNormalMap, MAX_CUSTOM_BRUSHES, MAX_SIDE, PROJECT_EXTENSION, PROJECT_FORMAT, PROJECT_VERSION, referencedCelIds } from "./core/types";
import { canvasSizeError, reframeOffset, TEMPLATE_SIZE } from "./core/canvasSize";
import { assertProjectBudget } from "./core/projectBudget";
import type { ExportProfile, GameMetadata, LayerId, MaterialChannel, PixelDocument, Pixels, Point, Rect, SelectionMask } from "./core/types";
import { addLayer, addGroup, mergeDown, mergeVisible, artMergePlan,
  flattenAll, updateLayer, transformReferenceLayer, addReferenceLayer,
  isLayerEffectivelyLocked, isLayerEffectivelyVisible, toggleClippingMask, toggleSolo } from "./core/layers";
import type { LayerSolo } from "./core/layers";
import { newRasterLayer } from "./core/layers/edit";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { formatColor, packRgba, parseColor, unpackRgba } from "./core/palette/color";
import type { RgbaImage } from "./core/palette/color";
import { appendUniqueColors, liveRecolor, setPaletteColor } from "./core/palette/ops";
import { pushRecentColor, readColorPreferences, toggleFavorite } from "./core/palette/recent";
import { upsertPaletteVariant } from "./core/palette/swap";
import { DEFAULT_ONION_SETTINGS } from "./core/timeline/onion";
import type { OnionSettings } from "./core/timeline/onion";
import { computeFrameDiff, previousFrameIndex } from "./core/timeline/frameDiff";
import { applySyncOutcomes, clearIssues, clearOpenIssues, fileStatus, frameDiffMode, reportIssue, visibleNotice } from "./core/statusBar";
import type { NoticeOptions, OpenRequest, ProjectWriteResult, SaveRequest, StatusIssue, StatusNotice, SyncOutcome } from "./core/statusBar";
import { StatusBar } from "./components/StatusBar";
import type { ShowCursor, StatusAction } from "./components/StatusBar";
import type { PreviewLoop } from "./core/timeline/playback";
import { createPlaybackPlan, MAX_DEFAULT_FPS, nextPlaybackFrames, normalizeDurationMs, resolvePreviewLoop, startPlayback } from "./core/timeline/playback";
import { applyPositionPlan, insertFrame, writeRasterCels, type PositionPlan } from "./core/timeline/ops";
import { getSocketAtFrame, setSlice9, transformMetadata } from "./core/metadata";
import type { MetadataTransform } from "./core/metadata";
import { changedBounds, preservesLockedAlpha, samePixelBuffer } from "./core/drawing/pixels";
import { intersectRects } from "./core/drawing/geometry";
import { centeredSymmetry, radialSegments } from "./core/drawing/symmetry";
import type { SymmetryOptions } from "./core/drawing/symmetry";
import { combineSelections, invertSelection, rectangleSelection } from "./core/selection/mask";
import { borderSelection, contractSelection, expandSelection, strokeSelection } from "./core/selection/modify";
import { wandSelection } from "./core/selection/wand";
import { commitFloating, createFloatingSelection, extractFloating, flipFloating, previewFloating, rotateFloatingQuarter, scaleFloating, translateFloating } from "./core/selection/transform";
import { alignmentDelta, defaultSelectionOptions, moveOutline, resizeBounds } from "./core/selection/workflow";
import type { TransformAction } from "./core/selection/workflow";
import { autoTrim, cropToSelection, scaleCanvas2x, scaleCanvasNearest } from "./core/fx/canvasOps";
import { orientCanvasCels } from "./core/normal/transform";
import { withRebasedAttachments } from "./core/metadata/assetPaths";
import { planSaveSync, profileSyncKey, type SaveSyncPlan } from "./core/profileSync";
import type { CanvasCrop } from "./core/fx/canvasOps";
import { isolatedPixelPreview, type IsolatedPreview } from "./core/fx/cleanup";
import { createCenterGuides, defaultGuidesState } from "./core/guides";
import type { GuidesState } from "./core/guides";
import { batchTransformCels } from "./core/selection/batchTransform";
import { rasterCelAccess, rasterScope, rasterTargets, type BatchCelScope } from "./core/selection/rasterTargets";
import { createAutoTileTemplate } from "./core/tiles/autotile";
import { addTile, addTilemapLayer, addTilesetAsset, createTilesetAsset } from "./core/tiles/tilesetOps";
import { transformTileStamp } from "./core/tiles/tilemap";
import { mergeTileStroke } from "./core/tiles/paintStroke";
import type { TileTransform } from "./core/tiles/tilemap";
import { createMotionPathReader, moveMotionNode, planMotionMove, toggleMotionTracking, validateMotionTracking, type MotionNode, type MotionTracking } from "./core/motion/motionPath";
import { getFrameStartTimes } from "./core/motion/audioSync";
import { getPbrBrushColor, materialChannelEnabled, readMaterialFrame, writeMaterialCel } from "./core/pbr/materialOps";
import { assertStampSize, captureCustomBrush } from "./core/drawing/customBrush";
import type { CapturedCustomBrush } from "./core/drawing/customBrush";
import type { PixelTextRaster } from "./core/drawing/pixelText";
import { applyRecentEdit, defaultSettings, mergeSettings, normalizeRecentFiles, resolveControlBarPosition, resolveRightClickAction, resolveThemeMode, saveSettingsChanges, startupSettings } from "./core/settings";
import type { RecentEdit, RecentFile, RightClickAction, Settings } from "./core/settings";
import type { AgentReview } from "./core/agentCompare";
import { runDocumentLint } from "./core/lintRunner";
import type { LintViolation } from "./core/lint";
import { resolveElementCenter, runThemeTransition } from "./core/themeTransition";
import type { ThemeOrigin } from "./core/themeTransition";
import { setLocale, t } from "./core/i18n";
import { checkForUpdate, downloadUpdate, friendlyUpdateError, INITIAL_DOWNLOAD_PROGRESS, installUpdateAndRestart, shouldShowUpdateToast } from "./core/updater";
import type { UpdateDialogState } from "./core/updater";
import { basename, chooseSave, readPixels, stem, tabTitle, writePixels } from "./native";
import { matchesFolderPlan, parentDirectory, pathKey } from "./core/projectAssets";
import { projectFolders } from "./core/projectHistory";
import { needsMapViewport } from "./core/tiles/mapViewport";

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
const LazyLargeMapPreview = lazy(() => import("./components/LargeMapPreview"));
const LazyFootCheck = lazy(() => import("./components/FootCheckDialog"));
const LazyMotionMove = lazy(() => import("./components/PositionReview").then(m => ({ default: m.MotionMoveReview })));
const LazyMotion = lazy(() => import("./components/MotionPanel"));
const LazyTiles = lazy(() => import("./components/TileLightPanel").then((module) => ({ default: module.TileWorkshopPanel })));
const LazyPbr = lazy(() => import("./components/TileLightPanel").then((module) => ({ default: module.PbrLightingPanel })));
const LazyReferenceBoard = lazy(() => import("./components/ReferenceBoard").then(({ ReferenceBoard }) => ({ default: ReferenceBoard })));
const LazyOnboardingTour = lazy(() => import("./components/OnboardingTour").then(({ OnboardingTour }) => ({ default: OnboardingTour })));
const LazyAgentConnect = lazy(() => import("./components/AgentConnectDialog"));
const LazyBmfont = lazy(() => import("./components/BmfontDialog"));
const LazyStylePipeline = lazy(() => import("./components/StylePipelineDialog"));
const LazyVisualDiff = lazy(() => import("./components/VisualDiffOverlay"));
const LazyArtCheck = lazy(() => import("./components/ArtCheckDialog"));
const LazyIsolatedPixels = lazy(() => import("./components/IsolatedPixelsDialog"));
const LazyTimeline = lazy(() => import("./components/Timeline").then(({ Timeline }) => ({ default: Timeline })));
const loadDialogs = () => import("./Dialogs");
const BatchDialog = lazy(() => loadDialogs().then(({ BatchDialog }) => ({ default: BatchDialog })));
const BrushDialog = lazy(() => loadDialogs().then(({ BrushDialog }) => ({ default: BrushDialog })));
const ColorDialog = lazy(() => loadDialogs().then(({ ColorDialog }) => ({ default: ColorDialog })));
const ConfirmDialog = lazy(() => loadDialogs().then(({ ConfirmDialog }) => ({ default: ConfirmDialog })));
const DitherDialog = lazy(() => loadDialogs().then(({ DitherDialog }) => ({ default: DitherDialog })));
const ExportDialog = lazy(() => loadDialogs().then(({ ExportDialog }) => ({ default: ExportDialog })));
const AlignFramesDialog = lazy(() => loadDialogs().then(({ AlignFramesDialog }) => ({ default: AlignFramesDialog })));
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
type Modal = { kind: "home" | "new" | "resize" | "keys" | "dither" | "ramp" | "settings" | "update" | "license" | "motion" | "batch" | "pixelate" | "pixelText" | "brushes" | "agentConnect" | "bmfont" | "stylePipeline" | "artCheck" }
  | { kind: "alignFrames"; tabId: string; selected: readonly string[]; mode?: "bottom" | "pivotCenter" }
  | { kind: "compare"; agent?: boolean }
  | { kind: "sprites"; capture: boolean; snapshot?: DocTab; frameIds: string[]; layerIds: string[]; variant: string | null }
  | { kind: "largeMap"; doc: PixelDocument; done?: () => void }
  | { kind: "saves"; focusId?: string; review: boolean }
  | { kind: "export"; slotItems?: boolean; profileId?: string }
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
  | { kind: "operation"; operation: OperationKind }
  | { kind: "variant"; id?: string }
  | { kind: "confirm"; tabId: string; name: string; path: string | null; conflict?: boolean; progress?: { index: number; total: number }; resolve: (answer: Answer) => void }
  | { kind: "recovery"; recoveryId?: string }
  | { kind: "restorePoints" };

type EditTarget = Pick<DocTab, "id" | "revision" | "activeFrame" | "activeLayer" | "selection">;
type ModalState = Modal & { owner?: { id: string; target?: EditTarget } };

function bindModal(next: Modal, current?: DocTab): ModalState {
  if (!current) return next;
  const { id, revision, activeFrame, activeLayer, selection } = current;
  switch (next.kind) {
    // Brushes and export can apply repeatedly. Alignment follows stable frame
    // IDs, recalculates its plan and rejects missing frames in the dialog.
    case "brushes": case "export": case "alignFrames":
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

type EditorView = InspectorChoice & LayerListState & {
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
type SyncResult = { profileId: string; profileName: string; success: boolean; elapsedMs: number; files: string[]; error: string | null };
type SyncState = { running: boolean; revisions: Record<string, string> };
type CloseState = { closing: string | null; quitting: boolean; finalizing: boolean };
type SaveAsTarget = { committedPath?: string };
type QueuedFileJob<T = unknown> = Promise<T> & { saveAs?: SaveAsTarget };
type ClipboardSource = { image: FloatingEdit['image']; selected: SelectionMask };
type HubState = { root: string | null; assets: bridge.WorkspaceAsset[]; query: string;
  activity: "idle" | "scanning" | "syncing"; message?: string; error?: string };

const brushKey = "pixelpen.brushes.v1";
const colorKey = "pixelpen.colors.v1";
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
  if (error === "PIXELPEN_RECOVERY_IN_USE") return label("另一窗口正在使用此恢复副本，可先恢复为独立副本。", "Another window is using this draft. You can recover an independent copy.");
  return error instanceof Error ? error.message : String(error);
};
const normalizedColor = (value: string) => formatColor(parseColor(value));
function freshDocument(name: string, width: number, height: number, fps = 8): PixelDocument {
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

function initialView(doc: PixelDocument): EditorView {
  const activeMap = doc.layers[doc.activeLayer];
  return { inspector: "paint", inspectMap: activeMap?.kind === "tilemap", inspectorScroll: new Map(), tile: { sandbox: { current: null }, wrapOpacity: 0.4, showGuide: true,
    gridPlacement: { offsetX: 0, offsetY: 0, spacingX: 0, spacingY: 0 },
    normalEditing: false, normalColor: "#8080FF", generation: { bevelWidth: 3, strength: 1, profile: "smooth" },
    invertY: false, previewLighting: false, light: { lx: doc.width / 2, ly: doc.height / 2,
      lz: Math.max(8, Math.round(Math.max(doc.width, doc.height) / 2)), ambient: 0.25, specular: 0.22, color: [255, 255, 255] } },
    pbr: null, tiles: tilePaletteForDocument(doc), motion: { target: null, radius: 6, visible: false },
    symmetry: { mode: "none" }, guides: defaultGuidesState(), grid: false, dark: null, frameDiff: false,
    variant: null, liveRecolor: false, solo: null, annotation: "pivot", annotationName: "", hold: false, annotationsVisible: false,
    hidden: new Set(), annotationId: null, timelineTag: null, onionEnabled: false, onion: { ...DEFAULT_ONION_SETTINGS } };
}

function currentDoc(tab: DocTab): PixelDocument {
  const { doc, activeFrame, activeLayer } = tab;
  return doc.activeFrame === activeFrame && doc.activeLayer === activeLayer ? doc : { ...doc, activeFrame, activeLayer };
}

function matchesEditTarget(current: DocTab | undefined, before: EditTarget) {
  return current?.id === before.id && current.revision === before.revision && current.selection === before.selection
    && current.activeFrame === before.activeFrame && current.activeLayer === before.activeLayer;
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

function checkCanvasBudget(w: number, h: number, doc: PixelDocument) {
  const issue = canvasSizeError(w, h, doc);
  if (issue) throw new Error(issue);
}

function checkEditorSize(doc: PixelDocument) {
  if (needsMapViewport(doc)) throw new Error(label(
    "地图边长超过 4096 像素，仅支持只读预览。当前工程未更改。",
    "Maps larger than 4096 px per side are preview-only. Your current project is unchanged.",
  ));
}

function pixelsForFrame(doc: PixelDocument, frameId: string, layerId: string | null, channel: MaterialChannel = "normal") {
  const frame = doc.frames.find(({ id }) => id === frameId);
  if (!frame) return {};
  const id = layerId === null ? getMaterialMaps(doc).cels[channel][frameId] : frame.cels[layerId];
  return { id, buffer: id ? doc.celStore.get(id) : undefined };
}

function canPaintMaterial(doc: PixelDocument, channel: MaterialChannel) {
  return doc.width <= MAX_SIDE && doc.height <= MAX_SIDE && materialChannelEnabled(doc, channel);
}

function paintTargetFor(doc: PixelDocument, channel: PbrLightingView["channel"], blank: Pixels): PaintTarget | null {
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

function normalizedSettings(value: unknown): Settings {
  const prefs = startupSettings(value);
  return { ...prefs, recentFiles: normalizeRecentFiles(prefs.recentFiles), lastTool: resolveTool(prefs.lastTool) };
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
  const settingsWritable = useRef(false);
  const settingsWrites = useRef<Promise<void | string>>(Promise.resolve());
  const savedSettings = useRef({ local: settings, stored: settings });
  const pendingRecentEdits = useRef<RecentEdit[]>([]);
  const queuedSettings = useRef<Settings | null>(null);
  const [installInfo, setInstallInfo] = useState<InstallInfo | null>(null);
  const installInfoRef = useRef<InstallInfo | null>(null);
  const [updateState, setUpdateState] = useState<UpdateDialogState>({ kind: "idle" });
  const [showConflicts, setShowConflicts] = useState(true);
  const conflicts = state.tabs.filter((item) => item.diskConflict);
  const agentReviews = useRef(new Map<string, AgentReview>());
  const updateStateRef = useRef<UpdateDialogState>(updateState);
  updateStateRef.current = updateState;
  const pendingUpdateRef = useRef<Update | null>(null);
  const updateCheckRef = useRef<{ foreground: boolean } | null>(null);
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
  const toolChoiceId = useRef(0);
  const [rememberedTools, setRememberedTools] = useState<Partial<Record<ToolFamily, Tool>>>({});
  // The tool is global. Only the document that started this annotation task follows it.
  const [annotationOwner, setAnnotationOwner] = useState<string | null>(null);
  const [move, setMove] = useState<MoveOptions>(defaultMove);
  // The inspector explicitly targets the layer selection. Keep the normal tool's Auto pick preference intact.
  const [moveSelectedOnly, setMoveSelectedOnly] = useState(false);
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
  const cursorStatus = useRef<ShowCursor>(null);
  const updateHover = useCallback<ShowCursor>((point, sample) => {
    cursorStatus.current?.(point, sample);
  }, []);
  const [draft, setDraft] = useState<StrokeDraft | null>(null);
  const [pointerAction, setPointerAction] = useState<PointerAction | null>(null);
  const committedStroke = useRef<FrameStroke | null>(null);
  const precedingPreview = useRef<StrokePreview | null>(null);
  const [documentDraft, setDocumentDraft] = useState<PixelDocument | null>(null);
  const [floatState, setFloatState] = useState<{ edit: FloatingEdit; hint?: string } | null>(null);
  const floating = floatState?.edit ?? null;
  const setFloating = (edit: FloatingEdit | null) => setFloatState(edit ? { edit } : null);
  const floatRef = useRef<FloatingEdit | null>(null);
  const [opacityDraft, setOpacityDraft] = useState<{ id: LayerId; opacity: number } | null>(null);
  const [referenceDraft, setReferenceDraft] = useState<(Point & { id: LayerId }) | null>(null);
  const [menu, setMenu] = useState<(MenuState & { tabTarget?: string }) | null>(null);
  const [pendingModal, publishModal] = useState<ModalState | null>(null);
  const modalRef = useRef<ModalState | null>(null);
  const mapPreviews = useRef<Extract<Modal, { kind: "largeMap" }>[]>([]);
  const [notice, setNotice] = useState<StatusNotice>();
  const [issues, setIssues] = useState<StatusIssue[]>([]);
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [sync, setSync] = useState<Record<string, SyncState>>({});
  const [audioRequested, setAudioRequested] = useState(false);
  const [refBoardOpen, setRefBoardOpen] = useState(false);
  const [dialogPixels, setDialogPixels] = useState<Pixels | null>(null);
  const [splashOpen, setSplashOpen] = useState(true);
  const [splashDone, setSplashDone] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [recoveryReady, setRecoveryReady] = useState(!runtime);
  const [finderPending, setFinderPending] = useState(false);
  const [finderOpening, setFinderOpening] = useState(false);
  const [tourOpen, setTourOpen] = useState(false);
  const autoTourCheckedRef = useRef(false);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  const [hubMounted, setHubMounted] = useState(false);
  const [hubVisible, setHubVisible] = useState(false);
  const [hub, setHub] = useState<HubState>({ root: null, assets: [], query: "", activity: "idle" });
  const hubRequest = useRef(0);
  const hubNavigation = useRef(0);
  const [historyAnchor, setHistoryAnchor] = useState<HTMLElement | null>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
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
  const [textStamp, setTextStamp] = useState<(PixelTextRaster & { fg: string; draft: PixelTextDraft }) | null>(null);
  const [macro, setMacro] = useState<bridge.MacroDef | null>(null);
  const macroCloseRequest = useRef<(() => void) | null>(null);
  const [macroLibrary, setMacroLibrary] = useState(() => {
    try { return readMacroLibrary(localStorage.getItem(macroKey)); }
    catch { return readMacroLibrary(null); }
  });
  const groups = useMemo(() => actionGroups(macroLibrary, settings.locale), [macroLibrary, settings.locale]);
  const [recoverySnapshots, setRecoverySnapshots] = useState<(RecoverySnapshot & { sourceTabId?: string })[]>([]);
  const draftsDuringScan = useRef<Set<string> | null>(null);
  const [paintReady, setPaintReady] = useState(false);
  const [nativeDialog, setNativeDialog] = useState(false);
  const nativeDialogRef = useRef(false);
  const noticeTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  const view = useRef<ViewActions>(null);
  const timelineHost = useRef<HTMLDivElement>(null);
  const welcomeButton = useRef<HTMLButtonElement>(null);
  const lastPath = useRef<string | null>(null);
  const fileQueues = useRef(new Map<string, QueuedFileJob>());
  const writingPaths = useRef(new Set<string>());
  const [filters, setFilters] = useState(() => new Map<string, AbortController>());
  const closeState = useRef<CloseState>({ closing: null, quitting: false, finalizing: false });
  const [finalizing, setFinalizing] = useState(false);
  const recoveryWrites = useRef(new Map<string, number>());
  const [closedTabs, setClosedTabs] = useState<SessionTab[]>([]);
  const [lastSession] = useState(() => {
    try { return runtime ? readSession(localStorage.getItem(SESSION_KEY)) : []; }
    catch { return []; }
  });
  const active = state.tabs.find(({ id }) => id === state.activeTabId);
  // Do not recalculate directory suffixes on each brush stroke or frame change.
  const openPathsKey = state.tabs.flatMap(item => item.path ? [item.path] : []).join("\0");
  const openFolders = useMemo(() => projectFolders(openPathsKey ? openPathsKey.split("\0") : []), [openPathsKey]);
  function displayTabName(item: DocTab) {
    const folder = item.path && openFolders.get(item.path);
    return folder ? (folder === "/" ? folder : folder + "/") + tabTitle(item) : tabTitle(item);
  }
  const tabId = active?.id ?? "";
  const owner = pendingModal?.owner;
  // Never render an old form with the newly opened document's callbacks.
  const modal = owner && (owner.id !== tabId || (owner.target && !matchesEditTarget(active, owner.target)))
    ? { kind: "changedTarget" as const, id: owner.id } : pendingModal;
  const staleEdit = modal?.kind === "changedTarget" || (modal?.kind === "motionPreview" ? !matchesEditTarget(active, modal.snapshot)
    : modal?.kind === "sprites" ? !!modal.snapshot && !matchesEditTarget(active, modal.snapshot)
    : modal?.kind === "alignFrames" && modal.tabId !== tabId);
  const originalTab = modal?.kind === "changedTarget" ? modal.id
    : modal?.kind === "sprites" || modal?.kind === "motionPreview" ? modal.snapshot?.id : undefined;
  const activeFilter = filters.get(tabId);
  const agent = useAgentDrawings(state.activeTabId, state.tabs, {
    // The startup scan can still return an archive after finish or discard removed it.
    closed: job => draftsDuringScan.current?.add(job.recoveryId),
    idle: job => keepAgentStream(job, true),
    interrupted: retainAgentDraft,
    error: (error, id) => tell(errorMessage(error), true, { tabId: tab(id) ? id : null, source: "agent" }),
  });
  const drawing = agent.drawings.get(tabId);
  // Undo applies to committed history or a local edit. Discarding an Agent
  // draft is a separate, explicit action (Escape or Cancel drawing).
  const canUndo = !drawing && !!(active?.history.undoDepth || floating || draft || documentDraft || referenceDraft);
  const canRedo = !drawing && !!active?.history.redoDepth;
  const lastAgentEdit = agentReviews.current.get(tabId);
  const savedStrokes = drawing?.kind === "stream" ? drawing.info.savedOpCount : 0;
  const pendingDrafts = useMemo(() => recoverySnapshots.filter(row => !row.path && row.docId.startsWith("agent-")), [recoverySnapshots]);
  const agentDraft = pendingDrafts.find(row => row.sourceTabId === tabId) ?? pendingDrafts[0];
  const draftOwner = agentDraft && state.tabs.find(item => item.id === agentDraft.sourceTabId);
  const doc = useMemo(() => active ? currentDoc(active) : null, [active?.doc, active?.activeFrame, active?.activeLayer]);
  const frame = active?.activeFrame ?? 0, layer = active?.activeLayer ?? 0;
  const editor = views[tabId];
  const canvasLayout = useCanvasLayout(active?.splitView, resolveControlBarPosition(settings.controlBarPosition));
  const timelineCollapsed = editor?.timelineMode === "auto" ? doc?.frames.length === 1 && layoutControls.preset !== "animation"
    : editor?.timelineMode ? editor.timelineMode === "collapsed" : layout.collapseTimeline;
  const timelineHeight = timelineCollapsed ? 37 : layout.timeline;
  function setTimelineCollapsed(collapsed: boolean) {
    patchEditor({ timelineMode: collapsed ? "collapsed" : "expanded" });
  }
  const canvasChecker = editor?.dark == null ? settings.themeChecker : editor.dark ? "dark" : "light";
  function toggleCanvasChecker() {
    const dark = canvasChecker !== "dark";
    patchEditor({ dark: dark === (settings.themeChecker === "dark") ? null : dark });
  }
  const compared = comparingSlot !== null ? active?.historySnapshots[comparingSlot] : null;
  const selection = active?.selection ?? null;
  const editingOutline = selectionOptions.outline && isSelectionTool(tool) && !!selection?.bounds.w;
  const primaryId = doc?.layers[layer]?.id ?? "";
  const picked = useMemo(() => editor?.layerSelection?.ids.includes(primaryId)
    ? editor.layerSelection : { ids: [primaryId], anchor: primaryId }, [editor?.layerSelection, primaryId]);
  const layerList = useMemo(() => layerListView(doc?.layers ?? [], editor?.layerSearch ?? "", editor?.layerFolds ?? new Map(),
    editor?.foldedAt && !editor.renamingLayer ? [editor.foldedAt] : picked.ids, editor?.renamingLayer),
  [doc?.layers, editor?.layerSearch, editor?.layerFolds, editor?.foldedAt, editor?.renamingLayer, picked.ids]);
  const layerCommands = useMemo(() => layerCommandState(doc, layerList, picked.ids, primaryId),
    [doc, layerList, picked.ids, primaryId]);
  const variant = doc?.paletteVariants.some(({ id }) => id === editor?.variant) ? editor.variant : null;
  const title = active?.path ? stem(active.path) : doc?.name ?? "PixelPen";
  const currentSync = sync[tabId];
  const hasProfiles = Boolean(doc?.exportProfiles.length);
  const synced = Boolean(active && doc?.exportProfiles.length && doc.exportProfiles.every(profile =>
    currentSync?.revisions[profile.id] === profileSyncKey(doc, profile, active.revision, active.path)));

  function tell(text: string, error = false, options: NoticeOptions & { whileFloating?: boolean } = {}) {
    // Async work uses its originating tab. A synchronous notice after addDocument belongs to the newly active tab.
    const id = options.tabId === undefined ? (error ? tabId || null : workspace.current.activeTabId) : options.tabId;
    if (id && !tab(id)) return;
    if (options.whileFloating) {
      // Keep one explanation with the pending edit. Moving, committing or cancelling it clears the hint.
      if (id === workspace.current.activeTabId) setFloatState(last => last && last.hint !== text ? { ...last, hint: text } : last);
      return;
    }
    if (error) {
      setNotice(previous => previous?.tabId === id ? undefined : previous);
      setIssues(old => reportIssue(old, { tabId: id, source: options.source ?? "general", text, save: options.save }));
      return;
    }
    if (id && id !== workspace.current.activeTabId) return;
    clearTimeout(noticeTimer.current);
    setNotice({ text, tabId: id });
    noticeTimer.current = window.setTimeout(() => setNotice(undefined), 4000);
  }
  const fail = (error: unknown) => tell(errorMessage(error), true);
  const resolveIssues = (id: string | null, ...sources: StatusIssue["source"][]) =>
    setIssues(old => clearIssues(old, id, ...sources));

  function publishSettings(next: Settings, transition?: { theme: "light" | "dark"; origin?: ThemeOrigin }) {
    if (settingsRef.current.locale !== next.locale) setNotice(undefined);
    if (next.themeChecker !== settingsRef.current.themeChecker) {
      setViews((previous) => Object.fromEntries(Object.entries(previous).map(([id, view]) => [id, { ...view, dark: null }])));
    }
    settingsRef.current = next;
    setLocale(next.locale);
    document.documentElement.lang = next.locale;
    // The transition callback can run after another tool or preference change.
    if (transition) {
      runThemeTransition(() => flushSync(() => setSettings(settingsRef.current)), transition.theme, transition.origin);
    } else {
      setSettings(next);
    }
  }

  function changeSettings(next: Settings, options?: { themeOrigin?: ThemeOrigin }) {
    const prevResolved = resolveThemeMode(settingsRef.current.themeMode, systemPrefersLightRef.current);
    const nextResolved = resolveThemeMode(next.themeMode, systemPrefersLightRef.current);
    publishSettings(next, nextResolved === prevResolved ? undefined : { theme: nextResolved, origin: options?.themeOrigin });
    persistSettings(next);
  }

  function editRecentFiles(edit: RecentEdit) {
    const next = applyRecentEdit(settingsRef.current, edit);
    publishSettings(next);
    persistSettings(next, edit);
  }

  function mergePendingSettings(before: Settings, next: Settings, stored: Settings) {
    // Compare the unmodified disk snapshot, but apply edits to the migrated preferences.
    return mergeSettings(before, next, normalizedSettings(stored), pendingRecentEdits.current);
  }

  function persistSettings(next: Settings, recentEdit?: RecentEdit) {
    // A failed read still lets this window run, but its in-memory defaults cannot replace user preferences.
    if (!settingsWritable.current) return;
    if (queuedSettings.current === next) return;
    queuedSettings.current = next;
    function finish(error?: string) {
      if (error === undefined) pendingRecentEdits.current.length = 0;
      // Only the latest queued snapshot determines whether the current preferences are saved.
      if (queuedSettings.current !== next) return;
      queuedSettings.current = null;
      if (error !== undefined) {
        const message = error || label("设置写入失败。", "Could not write settings.");
        tell(message, true, { tabId: null, source: "settings" });
        return message;
      }
      resolveIssues(null, "settings");
    }
    if (runtime) {
      settingsWrites.current = settingsWrites.current.then(async () => {
        // Diff against the last successful write when this job runs, including any failed edits.
        if (recentEdit) pendingRecentEdits.current.push(recentEdit);
        savedSettings.current = await saveSettingsChanges(savedSettings.current, next, bridge.saveSettings, mergePendingSettings);
      }).then(() => finish(), error => finish(errorMessage(error)));
    } else {
      try {
        if (recentEdit) pendingRecentEdits.current.push(recentEdit);
        const latest = JSON.parse(localStorage.getItem("pixelpen.settings") ?? "{}");
        const stored = mergePendingSettings(savedSettings.current.local, next, latest);
        localStorage.setItem("pixelpen.settings", JSON.stringify(stored));
        savedSettings.current = { local: next, stored };
        finish();
      }
      catch (error) { finish(errorMessage(error)); }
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
      hubNavigation.current++;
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

  function rememberPath(path: string, relocatedFrom?: string) {
    const edit = { path, relocatedFrom, openedAtMs: Date.now() };
    if (settingsWritable.current) return editRecentFiles(edit);
    // Include launch history in the close queue even if settings are still loading.
    settingsWrites.current = settingsReady.current.then(() => editRecentFiles(edit));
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
    if (patch.inspector) {
      if (id === tabId) setSidebarOpen(true);
      setAnnotationOwner(owner => owner === id ? null : owner);
    }
    setViews(previous => {
      const current = previous[id];
      if (!current) return previous;
      const next = { ...current, ...patch };
      if (patch.inspector) {
        // Explicit choices override the temporary task until a new task begins.
        next.inspectMap = false;
        if (next.inspector !== "light" && next.pbr && next.pbr.channel !== "diffuse") {
          next.pbr = { ...next.pbr, channel: "diffuse", previewLighting: false };
        }
      }
      return { ...previous, [id]: next };
    });
  }

  function syncTilePalette(id: string, next: PixelDocument, followLayer: boolean) {
    setViews(previous => {
      const view = previous[id];
      if (!view) return previous;
      const tiles = tilePaletteForDocument(next, view.tiles, followLayer);
      return tiles === view.tiles ? previous : { ...previous, [id]: { ...view, tiles } };
    });
  }

  function updateDocument(id: string, next: PixelDocument, history: DocTab["history"]) {
    const old = tab(id);
    if (!old) return;
    if (old.doc.frames !== next.frames || old.doc.metadata.sockets !== next.metadata.sockets) {
      // Invalidate before a subsequent edit can reuse a deleted endpoint's ID,
      // including edits to background tabs and changes made through history.
      setViews(previous => {
        const view = previous[id];
        if (!view) return previous;
        const previewLoop = view.previewLoop && resolvePreviewLoop(next.frames, view.previewLoop) ? view.previewLoop : undefined;
        const footCheck = view.footCheck && validateFootCheck(next, view.footCheck);
        if (previewLoop === view.previewLoop && footCheck === view.footCheck) return previous;
        return { ...previous, [id]: { ...view, previewLoop, footCheck } };
      });
    }
    if (old.doc.exportProfiles !== next.exportProfiles) {
      setIssues(previous => previous.filter(issue => issue.tabId !== id || issue.source !== "sync"
        || next.exportProfiles.some(profile => profile.id === issue.profileId)));
    }
    const beforeLayer = old.doc.layers[old.activeLayer], afterLayer = next.layers[next.activeLayer];
    const changedMap = beforeLayer?.id !== afterLayer?.id || beforeLayer?.tilesetId !== afterLayer?.tilesetId;
    if (old.doc.tilesets !== next.tilesets || (changedMap && afterLayer?.kind === "tilemap")) {
      syncTilePalette(id, next, changedMap);
    }
    const differentDimensions = old.doc.width !== next.width || old.doc.height !== next.height;
    if (old.doc.frames.length === 1 && next.frames.length > 1) {
      // Also cover a background tab, imports and commands that add several frames at once.
      setViews(previous => previous[id]?.timelineMode === "auto"
        ? { ...previous, [id]: { ...previous[id], timelineMode: "expanded" } } : previous);
    }
    if (old.doc.layers !== next.layers || old.doc.metadata.sockets !== next.metadata.sockets) {
      setViews(previous => {
        const view = previous[id];
        if (!view?.motion.target) return previous;
        const motion = validateMotionTracking(next, view.motion);
        return motion === view.motion ? previous : { ...previous, [id]: { ...view, motion } };
      });
    }
    if (old.doc.layers !== next.layers && (old.doc.layers.length !== next.layers.length ||
      old.doc.layers.some((node) => !next.layers.some((other) => node.id === other.id && node.kind === other.kind)))) {
      setViews(previous => {
        const view = previous[id];
        if (!view) return previous;
        const layerFolds = view.layerFolds && new Map([...view.layerFolds].filter(([key]) =>
          next.layers.some(layer => layer.id === key && layer.kind === "group")));
        const foldedAt = beforeLayer?.id === afterLayer?.id && view.foldedAt && layerFolds?.has(view.foldedAt)
          ? view.foldedAt : null;
        return { ...previous, [id]: { ...view, layerSelection: undefined, layerFolds, foldedAt } };
      });
    }
    updateWorkspace((state) => markDirty(state, id, { doc: next, history, activeFrame: next.activeFrame, activeLayer: next.activeLayer,
      selection: differentDimensions ? null : old.selection }));
    const changed = tab(id);
    if (changed && !changed.diskConflict && !isTabDirty(changed) && recoveryWrites.current.has(id)) clearRecovery(id);
    if (differentDimensions) {
      patchTab(id, (item) => ({ ...item, viewport: { zoom: null, pan: { x: 0, y: 0 } } }));
      setViews((previous) => {
        const view = previous[id];
        if (!view) return previous;
        const tile = view.tile;
        return { ...previous, [id]: { ...view, symmetry: centeredSymmetry(view.symmetry), tile: { ...tile,
          light: { ...tile.light, lx: next.width / 2, ly: next.height / 2 } } } };
      });
    }
  }

  function editDocument(apply: (doc: PixelDocument) => PixelDocument, id = tabId, title?: string,
    beforeUpdate?: (next: PixelDocument) => void, onError?: (message: string) => void) {
    const item = tab(id);
    if (!item) return false;
    try {
      const before = currentDoc(item);
      const after = apply(before);
      if (after === before) return true;
      checkEditorSize(after);
      assertProjectBudget(after, item);
      const command = documentDiff(before, after);
      if (!command) return true;
      beforeUpdate?.(after);
      updateDocument(id, after, item.history.record(command, { label: title }));
      return true;
    } catch (error) {
      if (onError) onError(errorMessage(error));
      else tell(errorMessage(error), true, { tabId: id });
      return false;
    }
  }

  function historyStep(redo: boolean) {
    if (agent.current(tabId) || !(redo ? canRedo : canUndo)) return;
    const transforming = !!floatRef.current;
    const cancelled = view.current?.cancel("history");
    setFloat(null);
    if (transforming || cancelled) { view.current?.focus(); return; }
    const item = tab();
    if (!item) return;
    const before = currentDoc(item);
    const result = redo ? item.history.redo(before) : item.history.undo(before);
    if (result.doc !== before) {
      patchEditor({ solo: null }, item.id);
      updateDocument(item.id, result.doc, result.history);
    }
    // Keep timeline undo/redo local so the next edit cannot clear canvas pixels.
    if (!timelineHost.current?.contains(document.activeElement)) view.current?.focus();
  }

  function toggleHistory() {
    if (!historyButton.current || historyButton.current.disabled) return;
    setMenu(null);
    settle();
    setComparingSlot(null);
    setHistoryAnchor(historyAnchor ? null : historyButton.current);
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
      if (!settle()) return;
      setPlaying(false);
    }
    if (layerId !== undefined) patchEditor({ layerSelection: undefined, locatedLayer: undefined, foldedAt: null }, id);
    patchTab(id, (item) => {
      const activeFrame = clamp(index, 0, item.doc.frames.length - 1);
      const target = layerId ? item.doc.layers.findIndex(({ id }) => id === layerId) : -1;
      const activeLayer = target >= 0 ? target : item.activeLayer;
      return activeFrame === item.activeFrame && activeLayer === item.activeLayer ? item : { ...item, activeFrame, activeLayer };
    });
    const selected = layerId === undefined ? undefined : tab(id);
    if (selected?.doc.layers[selected.activeLayer]?.kind === "tilemap") syncTilePalette(id, currentDoc(selected), true);
  }

  function selectTimelineCell(index: number, layerId?: string) {
    changeCell(index, layerId);
    // Switching pages while clicking the layer tree would interrupt double
    // clicks, search and multi-selection. Only follow explicit matrix jumps.
    if (layerId && layerId !== primaryId && doc) {
      patchEditor({ inspectMap: doc.layers.some(item => item.id === layerId && item.kind === "tilemap") });
    }
  }

  function locate(target: Destination) {
    if (target.kind === "layer") {
      changeCell(frame, target.layerId);
      setFocus(false);
      patchEditor({ inspector: "paint", layerSearch: null, locatedLayer: { id: target.layerId } });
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

  function layerAction(action: LayerAction, ids = picked.ids, discardHidden = false) {
    const current = tab();
    if (!doc || !current || current.id !== tabId || current.doc.layers !== doc.layers) return;
    const commands = layerCommandState(doc, layerList, ids, primaryId);
    const available = action === "delete" ? commands.remove
      : action === "visible" || action === "locked" ? commands.ready : commands[action];
    if (!available || !settle()) return;
    setPlaying(false);
    const snapshot = tab();
    if (!snapshot || snapshot.id !== tabId || snapshot.doc.layers !== doc.layers) return;
    const deletion = commands.deletion;
    if (action === "delete" && deletion?.hiddenCount && !discardHidden) {
      showModal({ kind: "deleteLayers", snapshot, ids, count: deletion.removed.size, hiddenCount: deletion.hiddenCount });
      return;
    }
    const titles = {
      group: label("编组", "Group layers"), ungroup: label("解组", "Ungroup layers"),
      duplicate: label("复制图层", "Duplicate layers"), delete: label("删除图层", "Delete layers"),
      locked: label("切换图层锁定", "Toggle layer locks"), visible: label("切换图层可见性", "Toggle visibility"),
    };
    let changed: LayerSelection | undefined;
    const ok = editDocument((base) => {
      const result = applyLayerAction(base, ids, action, label("图层组", "Group"), discardHidden);
      changed = { ids: result.ids, anchor: result.doc.layers[result.doc.activeLayer].id };
      return result.doc;
    }, tabId, titles[action]);
    if (ok && changed) patchEditor({ layerSelection: changed });
  }

  function beginLayerMove(point: Point, menu: Point | null, toggle: boolean) {
    if (!doc) return;
    if (layerCommands.outside && !menu && !toggle) {
      tell(label("请先在图层面板显示完整选择。", "Reveal the full selection in Layers first.")); return;
    }
    if (editor?.pbr && editor.pbr.channel !== "diffuse") {
      tell(label("请先切换到基础色通道。", "Switch to the diffuse channel first.")); return;
    }
    // Use the same IDs as keyboard nudges, even on blank pixels or ink from a different layer.
    // Ctrl-click and the context menu remain explicit ways to change the selection.
    if (!menu && !toggle && (moveSelectedOnly || !move.auto)) return picked.ids;
    const hits = hitLayers(doc, point, variant);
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
    if (!hits.length) return;
    if (movableLayers(doc, picked.ids).includes(hits[0].id)) return picked.ids;
    selectLayer(hits[0].id);
    return [hits[0].id];
  }

  function commitLayerMove(ids: LayerId[], delta: Point) {
    if (!doc || (!delta.x && !delta.y)) return;
    if (unlistedLayerCount(doc.layers, layerList, ids)) {
      tell(label("请先在图层面板显示完整选择。", "Reveal the full selection in Layers first.")); return;
    }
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
      const align = anchor.closest('.controls[data-dock="right"]') ? "right" : undefined;
      setMenu({ anchor, align, items, source });
    } else setMenu({ ...anchor, items, source });
  };
  const hoverMenu: OpenMenu = (anchor, items) => {
    if (menu?.source === "titlebar" && menu.anchor !== anchor) showMenu(anchor, items, "titlebar");
  };
  // File callbacks can finish in the same render turn. Settle an interrupted
  // request even if React never committed its dialog to the screen.
  function setModal(next: ModalState | null | ((current: ModalState | null) => ModalState | null), answer: Answer = "cancel") {
    const previous = modalRef.current;
    const value = typeof next === "function" ? next(previous) : next;
    if (value === previous) return;
    modalRef.current = value;
    publishModal(value);
    if (previous?.kind === "confirm") previous.resolve(answer);
    if (previous?.kind === "largeMap") previous.done?.();
  }

  function showNextMap() {
    const current = modalRef.current;
    if ((current && current.kind !== "home") || nativeDialogRef.current || closeState.current.closing || closeState.current.quitting) return;
    const next = mapPreviews.current.shift();
    if (next) showModal(next);
  }
  useEffect(showNextMap, [pendingModal, nativeDialog]);

  function showModal(next: Modal | { kind: "sprites"; capture: boolean }) {
    if (modalRef.current?.kind === "confirm" || modalRef.current?.kind === "largeMap") return;
    settle();
    setSpace(false);
    setPlaying(false);
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    // Freeze after settling any floating pixels. An async file open can still finish behind this dialog.
    setModal(next.kind === "sprites"
      ? { ...next, snapshot: tab(), frameIds: frameRange, layerIds: picked.ids, variant } : bindModal(next, tab()));
  }
  function closeModal() {
    setModal(null);
  }
  function setFloat(value: FloatingEdit | null) {
    if (value && !floatRef.current) {
      setNotice(undefined);
      // Text, paste and keyboard transforms need the same handoff as dragging.
      agent.interrupt(tabId);
    }
    // A late pointerup must not recreate a transform that was just committed or dismissed.
    if (!value && floatRef.current) view.current?.settle("pointer");
    floatRef.current = value;
    setFloating(value);
  }
  function settle(reason?: SyntheticEvent | "crop") {
    view.current?.settle();
    return dropFloat(reason === "crop");
  }
  function resetActiveTools() {
    setNotice(undefined);
    if (!settle()) return false;
    setPlaying(false);
    updateHover(null);
    setDraft(null);
    setDocumentDraft(null);
    setFrameRange([]);
    setMoveSelectedOnly(false);
    setMove((old) => old.scope === "current" ? old : { ...old, scope: "current" });
    setOpacityDraft(null);
    setReferenceDraft(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setDialogPixels(null);
    setSpace(false);
    committedStroke.current = null;
    precedingPreview.current = null;
    return true;
  }
  function switchDocument(id: string) {
    dismissHome();
    if (!resetActiveTools()) return;
    updateWorkspace((previous) => switchTab(previous, id));
  }
  function addDocument(doc: PixelDocument, path: string | null, dirty: boolean, id: string = crypto.randomUUID(), diskVersion?: string) {
    checkEditorSize(doc);
    dismissHome();
    if (!resetActiveTools()) throw new Error(label("请先处理未提交的浮动选区。", "Resolve the floating selection before opening a project."));
    const existingNames = workspace.current.tabs
      .filter((item) => item.id !== id)
      .map(tabTitle);
    const uniqueName = path ? doc.name : uniqueDocumentName(doc.name, existingNames);
    const finalDoc = uniqueName === doc.name ? doc : { ...doc, name: uniqueName };
    setViews((previous) => ({ ...previous, [id]: initialView(finalDoc) }));
    updateWorkspace((previous) => openTab(previous, { id, doc: finalDoc, path, diskVersion, dirty }));
    return id;
  }

  function addNewCanvas(doc: PixelDocument) {
    const id = addDocument(doc, null, true);
    if (doc.frames.length === 1 && !layout.collapseTimeline && layoutControls.preset !== "animation") {
      patchEditor({ timelineMode: "auto" }, id);
    }
    return id;
  }

  function rememberColor(value: string) {
    setColorPrefs((old) => old.recent[0] === value ? old : { ...old, recent: pushRecentColor(old.recent, value) });
  }
  function pickColor(value: string, secondary: boolean, remember = true) {
    const pbr = editor?.pbr;
    if (pbr && !secondary && pbr.channel !== "diffuse") {
      if (pbr.channel === "specular") {
        tell(label("请在高光通道选择材质预设。", "Choose a material preset in the Specular channel."));
        return;
      }
      const rgba = parseColor(value);
      const rgb = formatColor(rgba).slice(0, 7);
      patchEditor({ pbr: pbr.channel === "emission"
        ? { ...pbr, emissionColor: rgb, emissionStrength: (rgba & 255) / 255 }
        : { ...pbr, normalColor: rgb } });
    } else {
      const hex = normalizedColor(value);
      if (secondary) setBg(hex); else setFg(hex);
      if (remember) rememberColor(hex);
    }
  }

  function modeFor(family: ToolFamily): Tool {
    if (toolFamily(tool) === family) return tool;
    const mode = rememberedTools[family] ?? family;
    return mode === "stamp" && !stamp ? family : mode;
  }

  function toolForShortcut(next: Tool): Tool {
    const family = toolFamily(next);
    if (next !== family) return next;
    return family === toolFamily(tool) ? cycleTool(tool, Boolean(stamp)) : modeFor(family);
  }

  // A family key can target a remembered mode or cycle to the next one.
  // Named modes remain direct selections, including their own explicit bindings.
  function toolShortcut(id: ShortcutId) {
    if (!id.startsWith("tool.")) return shortcut(id);
    const mode = id.slice(5) as Tool;
    const family = toolFamily(mode);
    return [toolForShortcut(family) === mode && shortcut(`tool.${family}`), mode !== family && shortcut(id)]
      .filter(Boolean).join(" / ");
  }

  function pickTool(next: Tool, selectedOnly = false, options?: { focus?: boolean }) {
    if (next === "move") setMoveSelectedOnly(selectedOnly);
    // Remember the mode we leave, including a tool restored from startup settings.
    const family = toolFamily(tool);
    if (family !== toolFamily(next)) {
      setRememberedTools((old) => (old[family] ?? family) === tool ? old : { ...old, [family]: tool });
    }
    if (next !== tool || floatRef.current) {
      view.current?.settle("tool");
      if (!dropFloat()) return;
      setNotice(undefined);
    }
    if (next === "metadata" || tool === "metadata") setAnnotationOwner(next === "metadata" ? workspace.current.activeTabId : null);
    // Even reselecting the same tool supersedes a held eraser shortcut.
    const choiceId = ++toolChoiceId.current;
    setTool(next);
    if (settingsLoaded && settingsRef.current.lastTool !== next) {
      changeSettings({ ...settingsRef.current, lastTool: next });
    }
    if (options?.focus !== false) {
      // A title-bar command can select a tool while the asset drawer covers the canvas.
      setHubOpen(false);
      view.current?.focus();
    }
    return choiceId;
  }

  function patchBrush(change: Partial<BrushSettings>, target: Tool = tool) {
    setBrushLibrary((old) => changeToolBrush(old, change.rotation ? "select" : target, change));
  }
  function stepBrush(delta: number) {
    const key = context.size;
    if (!doc || !key || floatRef.current) return;
    setBrushLibrary((old) => changeToolBrush(old, tool, {
      [key]: Math.max(key === "sprayRadius" ? 2 : 1, Math.min(32, (old.tools[tool] ?? initialBrush)[key] + delta)),
    }));
  }
  function setSelection(value: SelectionMask, id = tabId) {
    patchTab(id, (item) => item.selection === value ? item : { ...item, selection: value });
  }
  function swapColors() {
    if (editor?.pbr && editor.pbr.channel !== "diffuse") {
      tell(label("请切回基础色再交换前景色与背景色。", "Switch to Base color to swap foreground and background."));
      return;
    }
    setFg(bg); setBg(fg);
  }

  const blank = useMemo(() => blankPixels(doc?.width ?? 1, doc?.height ?? 1), [doc?.width, doc?.height]);
  const paintChannel = editor?.pbr?.channel ?? "diffuse";
  const activeLayer = doc?.layers[layer];
  const mapTiles: TilemapPaletteView | null = editor && paintChannel === "diffuse" && activeLayer?.kind === "tilemap"
    ? activeLayer.tilesetId === editor.tiles.tilesetId ? editor.tiles : { ...editor.tiles, stamp: null, mode: "stamp" }
    : null;
  const context = toolContext(tool, brush, !!floating, mapTiles, resolveRightClickAction(settings.rightClickAction));
  const eraserBrush = brushLibrary.tools.eraser ?? initialBrush;
  const target = useMemo(() => doc ? paintTargetFor(doc, paintChannel, blank) : null, [doc, paintChannel, blank]);
  const transformTitle = !doc || selection || floating ? label("自由变换", "Free transform")
    : paintChannel === "diffuse" ? label("自由变换 · 整层", "Free transform · Entire layer")
    : label("自由变换 · 整个通道", "Free transform · Entire channel");
  const transformBlocked = !target ? label("请选择可见且未锁定的像素图层。", "Select a visible, unlocked raster layer.")
    : target.alphaLock ? label("请先关闭当前图层或关联图层的 Alpha Lock。", "Disable Alpha Lock on the current or linked layer first.")
    : selection && !selection.bounds.w ? label("选区为空，请重新选择或取消选区。", "Selection is empty. Select pixels or deselect.")
    : null;
  const currentChannel = useRef(paintChannel);
  useLayoutEffect(() => { currentChannel.current = paintChannel; }, [paintChannel]);

  function commitPaint(target: PaintTarget, pixels: Pixels, id = tabId, region?: Rect, color?: string,
    onBlocked?: (message: string) => void): boolean {
    const item = tab(id);
    if (!item) return false;
    const { frameId, layerId, celId } = target;
    const before = item.doc;
    const doc = currentDoc(item);
    // A pending transform or clipboard write can outlive a change to any linked layer.
    const access = layerId === null ? null : rasterCelAccess(doc, layerId, frameId);
    if (layerId !== null && (!access?.visible || access.locked || (access.alphaLock && !target.alphaLock))) {
      const reason = !access ? label("目标图层或帧已变化", "Target layer or frame changed")
        : !access.visible ? label("请显示目标图层", "Show the target layer")
        : access.locked ? label("请解锁目标或关联图层", "Unlock the target or linked layer")
        : label("请关闭目标或关联图层的 Alpha Lock", "Disable Alpha Lock on the target or linked layer");
      if (onBlocked) onBlocked(reason);
      else tell(reason, false, { tabId: id });
      return false;
    }
    if (layerId === null && !doc.frames.some(frame => frame.id === frameId)) return false;
    if (pixels.length !== doc.width * doc.height * 4 || pixels.length !== target.pixels.length) return false;
    const stored = pixelsForFrame(doc, frameId, layerId, target.channel);
    if (stored.id !== celId || (stored.buffer && stored.buffer !== target.pixels)) return false;
    // Only existing raster cels have a patch comparison below. An empty frame
    // must not gain a cel (or history entry) just because a preview touched it.
    const dirty = celId && layerId !== null && region ? region
      : changedBounds(target.pixels, pixels, doc.width, doc.height, region);
    if (!dirty) return true;
    if (access?.alphaLock && !preservesLockedAlpha(target.pixels, pixels, doc.width, dirty)) return false;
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
      const channel = target.channel;
      if (!channel || !canPaintMaterial(doc, channel)) return false;
      return editDocument((doc) => writeMaterialCel(doc, channel, frameId, pixels), id, toolName(tool), undefined, onBlocked);
    } else if (celId) {
      const command = captureCelPatch(doc, celId, dirty, target.pixels, pixels);
      if (!command) return true;
      const result = item.history.execute(doc, command, { label: toolName(tool) });
      rememberComposite(result.doc);
      updateDocument(id, result.doc, result.history);
    } else {
      const newId = "cel_" + crypto.randomUUID();
      const committed = editDocument((doc) => {
        const celStore = new Map(doc.celStore);
        celStore.set(newId, pixels);
        return { ...doc, celStore, frames: doc.frames.map((item) => item.id === frameId
          ? { ...item, cels: { ...item.cels, [layerId]: newId } } : item) };
      }, id, toolName(tool), rememberComposite, onBlocked);
      if (!committed) return false;
    }
    if (color && !target.channel) rememberColor(color);
    return true;
  }

  function beginFloat(useAll = false, copy = false): FloatingEdit | null {
    if (floatRef.current) return floatRef.current;
    if (!checkPixelCommand()) return null;
    if (transformBlocked) { tell(transformBlocked); return null; }
    const source = clipboardImage(useAll);
    if (!source || source.target.alphaLock) return null;
    const edit = { image: source.image, target: source.target, cut: copy ? null : source.selected };
    setFloat(edit);
    return edit;
  }

  function dropFloat(forCrop = false) {
    const edit = floatRef.current;
    const item = tab();
    if (!edit) return true;
    if (!item) return false;
    const { width, height } = item.doc;
    try {
      const next = commitFloating(edit.target.pixels, width, height, edit.image, { cut: edit.cut });
      // Cropping an empty intersection would only erase the original pixels.
      if (forCrop && !next.selection.bounds.w) {
        tell(label("画布内没有可裁切的选区", "No selection inside the canvas to crop"),
          false, { tabId: item.id, whileFloating: true });
        return false;
      }
      let reason = label("落位失败，请检查目标图层", "Cannot commit. Check the target layer");
      if (!commitPaint(edit.target, next.pixels, item.id, undefined, undefined, message => { reason = message; })) {
        tell(reason, false, { tabId: item.id, whileFloating: true });
        return false;
      }
      setFloat(null);
      setSelection(next.selection, item.id);
      return true;
    } catch (error) {
      tell(errorMessage(error), false, { tabId: item.id, whileFloating: true });
      return false;
    }
  }

  function transform(action: TransformAction) {
    try { applyTransform(action); }
    catch (error) { fail(error); }
  }

  function applyTransform(action: TransformAction) {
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
    if (nativeDialogRef.current || closeState.current.finalizing) return undefined;
    nativeDialogRef.current = true;
    setNativeDialog(true);
    setSpace(false);
    try { return await select(); }
    finally { nativeDialogRef.current = false; setNativeDialog(false); showNextMap(); }
  }

  function enqueueFile<T>(id: string, execute: () => Promise<T>, saveAs?: SaveAsTarget) {
    if (closeState.current.finalizing || !tab(id)) {
      return Promise.reject<T>(new Error(label("工程正在关闭或已关闭。", "The project is closing or has closed.")));
    }
    const queue = fileQueues.current;
    const previous = queue.get(id);
    const next: QueuedFileJob<T> = (previous ? previous.catch(() => {}) : Promise.resolve()).then(execute);
    // Keep a pending destination visible across intervening jobs.
    next.saveAs = saveAs ?? previous?.saveAs;
    queue.set(id, next);
    return next.finally(() => {
      const tail = queue.get(id);
      if (tail === next) queue.delete(id);
      // Existing saves captured this target. A fresh shortcut after the picker or
      // write failed must not inherit that failure from an unrelated queued job.
      else if (saveAs && tail?.saveAs === saveAs) delete tail.saveAs;
    });
  }

  function recordSync(snapshot: DocTab, doc: PixelDocument, results: SyncOutcome[]) {
    const { id, path, revision } = snapshot;
    const latest = tab(id);
    if (!latest) return;
    setSync(previous => {
      const revisions = { ...previous[id]?.revisions };
      for (const { profileId, success } of results) {
        const profile = doc.exportProfiles.find(item => item.id === profileId);
        if (success && profile) revisions[profileId] = profileSyncKey(doc, profile, revision, path);
        else delete revisions[profileId];
      }
      return { ...previous, [id]: { revisions, running: false } };
    });
    // A background tab can change or lose a preset during native work.
    const existing = doc.exportProfiles.filter(profile => latest.doc.exportProfiles.some(item => item.id === profile.id));
    setIssues(old => applySyncOutcomes(old, id, existing, results));
  }

  function failedSync(profile: ExportProfile, error: unknown): SyncResult {
    return { profileId: profile.id, profileName: profile.name, success: false, elapsedMs: 0, files: [], error: errorMessage(error) };
  }

  function setSyncRunning(id: string, running: boolean) {
    if (!tab(id)) return;
    setSync(previous => previous[id]?.running === running ? previous
      : { ...previous, [id]: { revisions: previous[id]?.revisions ?? {}, running } });
  }

  async function syncDocument(snapshot: DocTab, path: string | null, automatic: boolean, only?: string, plan?: SaveSyncPlan): Promise<SyncResult[]> {
    const doc = currentDoc(snapshot);
    const id = snapshot.id;
    const profiles = doc.exportProfiles.filter(profile => automatic ? profile.autoSyncOnSave : only === undefined || profile.id === only);
    if (only !== undefined && (!only.trim() || profiles.length !== 1)) {
      throw new Error(label("重试目标无效，请检查导出预设。", "Invalid retry target. Check the export profiles."));
    }
    if (!profiles.length) return [];
    setSyncRunning(id, true);
    let results: SyncResult[] = [];
    if (plan) {
      for (const profile of profiles) {
        const job = plan.jobs.get(profile.id);
        try {
          if (job?.error) throw new Error(job.error);
          if (!job?.outputs.length) throw new Error(label("请重新核对输出。", "Review the outputs again."));
          for (const [index, key] of job.keys.entries()) {
            const owner = plan.published.get(key);
            if (owner) throw new Error(label("输出路径冲突", "Output conflict") + " · " + job.outputs[index].path + " · " + owner + " ↔ " + job.label);
          }
          const result = await bridge.publishExportProfile(doc, path, profile, {}, job.outputs);
          if (result?.profileId !== profile.id) throw new Error(label("导出预设不匹配。", "Unexpected export profile."));
          if (result.success) for (const key of job.keys) plan.published.set(key, job.label);
          results.push(result);
        } catch (error) {
          results.push(failedSync(profile, error));
        }
      }
    } else {
      try {
        const headers: Record<string, string> = { "x-pixelpen-all-profiles": "1" };
        if (only !== undefined) headers["x-pixelpen-retry-index"] = String(doc.exportProfiles.indexOf(profiles[0]));
        results = await invoke<SyncResult[]>("sync_all_profiles", bridge.encodeProjectPacket(doc, path ?? undefined),
          automatic ? undefined : { headers });
      } catch (error) {
        results = profiles.map(profile => failedSync(profile, error));
      }
    }
    const latest = tab(id);
    if (!latest) return results;
    recordSync(snapshot, doc, plan ? results.map(result => ({ ...result, batchPeers: plan.peers,
      batchOutputs: plan.published, firstSavePaths: plan.firstSavePaths })) : results);
    if (results.every(result => result.success)) {
      tell((automatic && isTabDirty(latest) ? savedLabel(latest) : label("已同步 · ", "Synced · ")) + syncDescription(results), false, { tabId: id });
    } else if (automatic && path && isTabDirty(latest)) {
      tell(savedLabel(latest) + basename(path), false, { tabId: id });
    } else {
      setNotice(previous => previous?.tabId === id ? undefined : previous);
    }
    return results;
  }

  async function syncSavedBatch(items: DocTab[], selected: readonly DocTab[], firstSavePaths: ReadonlyMap<string, string>) {
    const results: SyncOutcome[] = [];
    // A failed save still owns its output names. Check the full selection, but
    // publish only successful saves with their final paths and rebased assets.
    const saved = new Map(items.map(snapshot => [snapshot.id, snapshot]));
    const sources = selected.map(item => saved.get(item.id) ?? item)
      .filter(item => item.doc.exportProfiles.some(profile => profile.autoSyncOnSave));
    const plans = sources.length > 1 ? await planSaveSync(sources, bridge.previewExportProfile, undefined, label, undefined, firstSavePaths) : undefined;
    for (const snapshot of items) {
      const plan = plans?.get(snapshot.id);
      try {
        results.push(...await enqueueFile(snapshot.id, async () => {
          const current = tab(snapshot.id);
          if (!current || current.path !== snapshot.path || current.diskVersion !== snapshot.diskVersion
            || current.savedDoc !== snapshot.doc || current.diskConflict) {
            throw new Error(label("工程已变化，请重新核对输出。", "Project changed. Review the outputs again."));
          }
          return syncDocument(snapshot, snapshot.path, true, undefined, plan);
        }));
      } catch (error) {
        const failed = snapshot.doc.exportProfiles.filter(p => p.autoSyncOnSave)
          .map(p => ({ ...failedSync(p, error), batchPeers: plan?.peers, batchOutputs: plan?.published, firstSavePaths: plan?.firstSavePaths }));
        recordSync(snapshot, snapshot.doc, failed);
        results.push(...failed);
      }
    }
    return results;
  }

  function requestSync() { syncProfiles(); }

  function syncProfiles(profileId?: string) {
    if (!settle()) return;
    const item = tab();
    if (!item?.doc.exportProfiles.length) return;
    const retry = profileId === undefined ? undefined : issues.find(issue => issue.source === "sync"
      && issue.tabId === item.id && issue.profileId === profileId);
    if (retry?.batchPeers?.length) {
      // Reserve the retry through its entire preview, including queue time.
      if (sync[item.id]?.running) return;
      setSyncRunning(item.id, true);
    }
    void enqueueFile(item.id, async () => {
      const checkTarget = () => {
        const current = tab(item.id);
        if (!current || item.revision !== current.revision || item.path !== current.path
          || (profileId !== undefined && (item.diskVersion !== current.diskVersion || current.diskConflict || agent.current(current.id)))) {
          throw new Error(label("同步目标已变化，请重新检查预设。", "Sync target changed. Review the profile again."));
        }
      };
      checkTarget();
      // Changing a tile/map frame doesn't increment the revision. Use the click snapshot.
      let plan: SaveSyncPlan | undefined;
      if (retry?.batchPeers?.length) {
        const guards = retry.batchPeers.map(id => {
          const peer = tab(id);
          if (!peer || peer.diskConflict || (peer.path && !peer.savedDoc)) throw new Error(label("无法核对同批工程，请重新检查输出。",
            "Cannot verify the other projects in this batch. Review the outputs again."));
          // A cancelled first save has only an in-memory plan. A saved peer
          // can also fix its preset and retry without saving the PXP again.
          return { id, path: peer.path, doc: !peer.savedDoc || isTabDirty(peer) ? currentDoc(peer) : peer.savedDoc,
            revision: peer.revision, savedDoc: peer.savedDoc };
        });
        plan = (await planSaveSync([{ ...item, doc: currentDoc(item) }, ...guards],
          bridge.previewExportProfile, item.id, label, retry.batchOutputs, retry.firstSavePaths)).get(item.id);
        checkTarget();
        for (const guard of guards) {
          const peer = tab(guard.id);
          if (!peer || peer.diskConflict || peer.path !== guard.path || peer.savedDoc !== guard.savedDoc || peer.revision !== guard.revision) {
            throw new Error(label("同批工程已变化，请重新检查输出。", "Another project changed. Review the outputs again."));
          }
        }
      }
      await syncDocument(item, item.path, false, profileId, plan);
    }).catch(error => {
      if (!retry?.batchPeers?.length) return tell(errorMessage(error), true, { tabId: item.id });
      setSyncRunning(item.id, false);
      // A failed preflight belongs to this retry. A subsequent success clears it.
      const profile = item.doc.exportProfiles.find(p => p.id === profileId);
      setNotice(previous => previous?.tabId === item.id ? undefined : previous);
      setIssues(previous => previous.map(issue => issue === retry
        ? { ...issue, text: errorMessage(error), profileName: profile?.name, outputDir: profile?.outputDir } : issue));
    });
  }

  function clearRecovery(id: string) {
    recoveryWrites.current.delete(id);
    resolveIssues(id, "recovery", "recoveryCleanup");
    if (runtime) void bridge.clearRecoverySnapshot(id).catch(error =>
      tell(errorMessage(error), true, { tabId: tab(id) ? id : null, source: "recoveryCleanup" }));
  }

  async function saveTabRecovery(item: DocTab) {
    recoveryWrites.current.set(item.id, item.revision);
    try {
      // Each rotated version can predate a Save As or outlive the session's old path.
      await bridge.saveRecoverySnapshot(item.id, withRebasedAttachments(currentDoc(item), item.path, null));
      if (recoveryWrites.current.get(item.id) === item.revision) resolveIssues(item.id, "recovery");
    } catch (error) {
      if (recoveryWrites.current.get(item.id) === item.revision) recoveryWrites.current.delete(item.id);
      throw error;
    }
  }

  function flagConflict(id: string, path: string) {
    const item = tab(id);
    if (!item?.path || pathKey(item.path) !== pathKey(path)) return;
    setNotice(previous => previous?.tabId === id ? undefined : previous);
    patchTab(id, (value) => ({ ...value, diskConflict: true }));
    setShowConflicts(true);
  }

  function openSaves(focusId?: string) {
    if (!runtime) return;
    showModal({ kind: "saves", focusId, review: !!focusId && !!tab(focusId)?.diskConflict });
  }

  function checkWritePath(path: string, owner?: string) {
    const key = pathKey(path);
    if (writingPaths.current.has(key)) {
      throw new Error(label("该文件正在保存，请稍后重试。", "This file is being saved. Try again shortly."));
    }
    if (workspace.current.tabs.some(other => other.id !== owner && other.path && pathKey(other.path) === key)) {
      throw new Error(label("该文件已在标签中打开，请另选文件。", "This file is already open. Choose a different file."));
    }
    return key;
  }

  function chooseProjectTarget(name: string, title: string, previous: string | null, request: SaveRequest, owner?: string) {
    return choose(async () => {
      const selected = await chooseSave(name, PROJECT_EXTENSION, title, previous);
      if (!selected) return;
      request.path = selected;
      // Capture before encoding. Even a file created just after the picker closed
      // needs an explicit confirmation for this particular disk version.
      const target = await bridge.inspectProjectTarget(selected);
      const key = checkWritePath(target.path, owner);
      const source = owner && tab(owner)?.path;
      if ((!source || pathKey(source) !== key) && target.diskVersion !== bridge.FILE_MISSING
        && !await confirmDialog(label("确认替换现有工程？\n", "Replace the existing project?\n") + target.path,
          { title: label("另存为", "Save As"), kind: "warning" })) return;
      return target;
    });
  }

  function savedLabel(latest?: DocTab) {
    return latest && isTabDirty(latest)
      ? label("已保存较早版本，仍有未保存的更改 · ", "Earlier version saved. New changes are unsaved · ")
      : label("已保存 · ", "Saved · ");
  }

  // A manual save during a stream captures exactly what is on screen at the
  // shortcut. The dialog must not block new strokes or change the target path.
  async function saveDrawingCopy(item: DocTab, job: StreamDrawing): Promise<boolean> {
    const visible = agent.displayedDraft(job) ?? currentDoc(item);
    const name = (item.path ? stem(item.path) : item.doc.name) + label(" · 作画进度", " · Progress");
    const target = await chooseProjectTarget(name, label("保存当前作画进度副本", "Save drawing progress as a copy"),
      item.path ?? lastPath.current, { as: true });
    if (!target) return false;
    const { path, diskVersion } = target;
    const key = checkWritePath(path);
    writingPaths.current.add(key);
    try { await bridge.saveProject(path, withRebasedAttachments(pointCopy(visible, "", item.path), null, path), diskVersion); }
    finally { writingPaths.current.delete(key); }
    rememberPath(path);
    tell(label("已保存作画进度副本 · ", "Saved a copy of drawing progress · ") + basename(path), false, { tabId: item.id });
    return true;
  }

  function saveDocument(id: string, as = false, path?: string): Promise<boolean> {
    const item = tab(id);
    const job = agent.current(id);
    const request = { as, path };
    const copy = item && job?.kind === "stream";
    const save = copy ? saveDrawingCopy(item, job) : writeDocument(id, request).then(result => result.saved);
    return save.catch((error) => {
      if (copy) tell(errorMessage(error), true, { tabId: id });
      else if (error === bridge.FILE_CHANGED) openSaves(id);
      return false;
    });
  }

  // File operations for a tab are serialized. Only show "Saving" while a project write is in flight.
  async function persistProject(id: string, path: string, doc: PixelDocument, version?: string) {
    setSaving(previous => new Set(previous).add(id));
    try {
      const diskVersion = await bridge.saveProject(path, doc, version);
      resolveIssues(id, "save", "reload");
      return diskVersion;
    } finally {
      setSaving(previous => { const next = new Set(previous); next.delete(id); return next; });
    }
  }

  // SaveManager calls the same callback for the entire selection, one tab at a time.
  // A later tab's Save As can leave its queue while the first tab is still writing.
  const batchTargets = modal?.kind === "saves"
    ? new Map(Array.from(fileQueues.current, ([id, job]) => [id, job.saveAs] as const)) : undefined;

  function writeDocument(id: string, request: SaveRequest, reviewed?: { path: string; revision: number; version: string }, batchRevision?: number,
    pending?: DocTab[]): Promise<ProjectWriteResult> {
    if (id === workspace.current.activeTabId && !settle()) return Promise.resolve({ saved: false });
    const prior = (batchRevision === undefined ? undefined : batchTargets?.get(id)) ?? fileQueues.current.get(id)?.saveAs;
    const initialPath = tab(id)?.path;
    request.as ||= (!initialPath && !prior) || (!!request.path && (!initialPath || pathKey(request.path) !== pathKey(initialPath)));
    const saveAs: SaveAsTarget | undefined = request.as ? {} : undefined;
    return enqueueFile<ProjectWriteResult>(id, async () => {
      const original = tab(id);
      if (!original || (batchRevision !== undefined && (!canBatchSave(original) || original.revision !== batchRevision))) return { saved: false };
      // Ctrl+S queued behind Save As may follow only that exact successful operation.
      // A rejected or cancelled picker/write must never fall back to the old file.
      if (!saveAs && prior && (!prior.committedPath || original.path !== prior.committedPath)) return { saved: false };
      const streaming = agent.current(id);
      if (streaming?.kind === "stream" && streaming.info.opCount) {
        throw new Error(label("草稿已暂存。保存工程前，请先选择「应用并结束」。",
          "Draft backed up. Choose Apply and finish before saving the project."));
      }
      const suggested = request.path ?? original.path;
      const target = request.as
        ? await chooseProjectTarget(suggested ? stem(suggested) : original.doc.name, label("保存工程", "Save project"),
          suggested ?? lastPath.current, request, id)
        : { path: original.path, diskVersion: original.diskVersion };
      if (!target?.path) return { saved: false };
      const path = target.path;
      request.path = path;
      const snapshot = tab(id);
      if (!snapshot || (batchRevision !== undefined && snapshot.revision !== batchRevision)) return { saved: false };
      const key = checkWritePath(path, id);
      const same = snapshot.path && pathKey(snapshot.path) === key;
      if (reviewed && (reviewed.path !== path || reviewed.revision !== snapshot.revision)) {
        throw new Error(label("工程已变化，请重新核对。", "The project changed. Review it again."));
      }
      if (same && snapshot.diskConflict && !reviewed) throw bridge.FILE_CHANGED;
      const doc = withRebasedAttachments(currentDoc(snapshot), snapshot.path, path);
      writingPaths.current.add(key);
      try {
        const diskVersion = await persistProject(id, path, doc, same ? reviewed?.version ?? snapshot.diskVersion : target.diskVersion);
        updateWorkspace((previous) => markSaved(previous, id, { doc, revision: snapshot.revision, point: snapshot.history.point, path, diskVersion }));
        if (saveAs) saveAs.committedPath = path;
      } catch (error) {
        if (same && error === bridge.FILE_CHANGED) flagConflict(id, path);
        if (!same && error === bridge.FILE_CHANGED) throw new Error(errorMessage(error));
        throw error;
      } finally {
        writingPaths.current.delete(key);
      }
      if (runtime) void bridge.markSelfSavedPath(path).catch(() => {});
      lastPath.current = path;
      rememberPath(path);
      const latest = tab(id);
      if (latest && !isTabDirty(latest)) clearRecovery(id);
      const autoSync = doc.exportProfiles.some(profile => profile.autoSyncOnSave);
      if ((request.as && !autoSync) || (latest && isTabDirty(latest))) tell(savedLabel(latest) + basename(path), false, { tabId: id });
      if (autoSync && pending) {
        pending.push({ ...snapshot, doc, path, diskVersion: latest?.diskVersion });
        return { saved: true, sync: [] };
      }
      const sync = autoSync ? await syncDocument({ ...snapshot, doc, path }, path, true) : [];
      return { saved: true, sync };
    }, saveAs).catch(error => {
      // The same retry request must survive closing SaveManager, including a chosen Save As path.
      if (error !== bridge.FILE_CHANGED) tell(errorMessage(error), true, { tabId: id, source: "save", save: request });
      throw error;
    });
  }

  async function openFile(path: string, relocatedFrom?: string, { stillWanted, allowPreview = true, closed }: {
    stillWanted?: () => boolean; allowPreview?: boolean; closed?: SessionTab;
  } = {}) {
    // Native drops bypass the inert editor. Even an already open path queues a
    // preferences write, which could prompt after recovery cleanup has started.
    if (closeState.current.finalizing) return;
    const remember = () => {
      const paths = relocatedFrom ? [path, relocatedFrom] : [path];
      const keys = paths.map(pathKey);
      setIssues(old => clearOpenIssues(old, ...paths));
      setClosedTabs(old => old.filter(item => !item.path || !keys.includes(pathKey(item.path))));
      rememberPath(path, relocatedFrom);
    };
    const isOpen = () => workspace.current.tabs.find(item => item.path && pathKey(item.path) === pathKey(path));
    const existing = isOpen();
    if (existing) { switchDocument(existing.id); remember(); return existing.id; }
    checkWritePath(path);
    const aseprite = /\.ase(?:prite)?$/i.test(path);
    const gif = /\.gif$/i.test(path);
    const { doc, diskVersion, destination } = aseprite || gif
      ? { doc: await (aseprite ? bridge.importAseprite(path) : bridge.importGif(path)), diskVersion: undefined, destination: undefined }
      : await bridge.openProjectFile(path);
    if (closeState.current.finalizing || (stillWanted && !stillWanted())) return;
    if (destination && destination !== path) {
      relocatedFrom ??= path;
      path = destination;
    }
    const opened = isOpen();
    if (opened) { switchDocument(opened.id); remember(); return opened.id; }
    checkWritePath(path);
    if (allowPreview && needsMapViewport(doc)) {
      remember();
      // Keep this document out of the editor and wait before advancing a multi-file import.
      await new Promise<void>(done => {
        mapPreviews.current.push({ kind: "largeMap", doc, done });
        showNextMap();
      });
      return;
    }
    const imported = aseprite || gif || /\.png$/i.test(path);
    lastPath.current = path;
    const id = addDocument(doc, imported ? null : path, imported, undefined, diskVersion);
    // Relocating to an already open document must leave its current view alone.
    if (closed && !imported) patchTab(id, item => restoreView(item, closed));
    remember();
    if (imported) tell(label("已导入为可编辑工程 · ", "Imported as an editable project · ") + basename(path));
    return id;
  }

  async function openFiles(paths: readonly string[]) {
    const errors = await runImportQueue(paths, async path => { await lifecycle.current.openFile(path); });
    for (const { path, error } of errors) reportOpenFailure({ path }, error);
  }

  function requestOpen() {
    if (nativeDialogRef.current || !runtime) return;
    settle();
    void choose(() => open({ multiple: true, filters: [
      { name: label("支持的文件", "Supported files"), extensions: OPEN_EXTENSIONS },
      { name: "PixelPen", extensions: [PROJECT_EXTENSION] },
      { name: "PNG", extensions: ["png"] }, { name: "GIF", extensions: ["gif"] },
      { name: "Aseprite", extensions: ["ase", "aseprite"] },
    ] }))
      .then(paths => openFiles(paths ?? [])).catch(fail);
  }

  function reportOpenFailure(request: OpenRequest, error: unknown) {
    setIssues(old => reportIssue(old, { tabId: null, source: "open", open: request, text: errorMessage(error) }));
  }

  async function openFromHistory(request: OpenRequest) {
    const { path, relocatedFrom, closed } = request;
    try {
      await openFile(path, relocatedFrom, { closed });
    } catch (error) {
      reportOpenFailure(request, error);
    }
  }

  function relocateAction(path: string, closed?: SessionTab) {
    return { text: label("重新定位并打开…", "Relocate and open…"), icon: FolderOpen, disabled: !runtime,
      action: () => {
        const origin = modalRef.current;
        void choose(() => open({ multiple: false, title: label("重新定位 · ", "Locate ") + basename(path),
          filters: [{ name: "PixelPen", extensions: closed ? [PROJECT_EXTENSION] : OPEN_EXTENSIONS }] }))
          .then(next => {
            if (!next) return;
            // Match opening a recent project directly. Its retry actions live in the status bar.
            dismissHome(origin);
            return openFromHistory({ path: next, relocatedFrom: path, closed });
          })
          .catch(error => { dismissHome(origin); reportOpenFailure({ path, closed }, error); });
      } };
  }

  function removeRecentAction(path: string) {
    return { text: label("从最近项目移除", "Remove from recent projects"), icon: X,
      action: () => {
        editRecentFiles({ path, action: "remove" });
        setIssues(old => clearOpenIssues(old, path));
      } };
  }

  function openActions(request: OpenRequest) {
    const path = request.relocatedFrom ?? request.path;
    const actions: { text: string; action: () => void }[] = [
      { text: label("重试", "Retry"), action: () => { void openFromHistory(request); } },
      relocateAction(path, request.closed),
    ];
    if (request.closed) {
      actions.push({ text: label("跳过此条", "Skip this entry"), action: () => {
        setClosedTabs(items => items.filter(item => item !== request.closed));
        setIssues(old => clearOpenIssues(old, path));
      } });
    } else if (settings.recentFiles.some(item => pathKey(item.path) === pathKey(path))) {
      actions.push(removeRecentAction(path));
    }
    return actions;
  }

  function showRecentActions(anchor: Parameters<OpenMenu>[0], { path, pinned }: RecentFile) {
    showMenu(anchor, [
      { text: pinned ? label("取消固定", "Unpin") : label("固定到顶部", "Pin to top"), icon: Pin,
        action: () => editRecentFiles({ path, action: { pinned: !pinned } }) },
      { text: label("在文件夹中显示", "Show in folder"), icon: Folder, disabled: !runtime,
        action: () => {
          const origin = modalRef.current;
          void bridge.revealProjectFile(path).catch(error => {
            dismissHome(origin);
            tell(errorMessage(error), true, { tabId: null });
          });
        } },
      relocateAction(path),
      null,
      removeRecentAction(path),
    ]);
  }

  async function settleForClose(id: string) {
    // A new stroke, floating selection or another file job can arrive at any
    // await. Re-read the tail and settle input after the last job completes.
    for (;;) {
      if (id === workspace.current.activeTabId && !settle()) return;
      const pending = fileQueues.current.get(id);
      if (!pending) return tab(id);
      await pending.catch(() => {});
    }
  }

  function stillApproved(item?: DocTab) {
    if (!item || fileQueues.current.has(item.id)) return false;
    const current = tab(item.id);
    return current?.revision === item.revision && current.path === item.path
      && current.diskVersion === item.diskVersion && current.diskConflict === item.diskConflict;
  }

  async function protect(id: string, nextPrompt?: () => { index: number; total: number }) {
    const current = await settleForClose(id);
    if (!current || (modalRef.current && modalRef.current.kind !== "update")) return;
    if (!isTabDirty(current) && !current.diskConflict) return current;
    const answer = await new Promise<Answer>((resolve) => setModal({
      kind: "confirm", tabId: id, name: tabTitle(current), path: current.path, conflict: current.diskConflict, progress: nextPrompt?.(), resolve,
    }));
    if (answer === "cancel") return;
    if (id === workspace.current.activeTabId && !settle()) return;
    if (!stillApproved(current)) {
      tell(label("确认期间工程已变化，已保留标签。", "The project changed during confirmation. Keeping this tab open."));
      return;
    }
    if (answer === "discard") return current;
    if (!await saveDocument(id, !!current.diskConflict)) return;
    const saved = await settleForClose(id);
    if (!saved || isTabDirty(saved) || saved.diskConflict) {
      tell(label("保存期间又收到更改，标签仍保持打开。", "Changes arrived while saving; keeping tab open."));
      return;
    }
    return saved;
  }

  function removeDocument(id: string) {
    const item = tab(id);
    if (!item) return;
    if (workspace.current.activeTabId === id && (!resetActiveTools() || !stillApproved(item))) return;
    // Reopen from disk only. Explicitly discarded edits stay discarded.
    if (item.path) {
      const saved = sessionTab(item, true);
      const key = pathKey(item.path);
      setClosedTabs((items) => [saved, ...items.filter(t => t.path && pathKey(t.path) !== key)].slice(0, 10));
    }
    resolveIssues(id);
    agent.forget(id);
    agentReviews.current.delete(id);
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
    await openFromHistory({ path: saved.path, closed: saved });
  }

  function requestClose(id = tabId) {
    if (!id || closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modalRef.current) return;
    closeState.current.closing = id;
    agent.interrupt(id);
    void protect(id).then(approved => {
      if (!approved) return;
      if (id === workspace.current.activeTabId && !settle()) return;
      if (stillApproved(approved)) removeDocument(id);
      else tell(label("关闭期间又收到更改，已保留标签。", "Changes arrived while closing. Keeping this tab open."));
    }).catch(error => tell(errorMessage(error), true, { tabId: id }))
      .finally(() => { closeState.current.closing = null; showNextMap(); });
  }

  function stepTab(step: -1 | 1) {
    const id = adjacentTab(workspace.current.tabs, workspace.current.activeTabId, step);
    if (id) switchDocument(id);
  }

  function closeSavedNeighbors(id: string, rightOnly: boolean) {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modal) return;
    if (!settle()) return;
    const neighbors = cleanNeighbors(workspace.current.tabs, id, rightOnly, fileQueues.current).filter(item => !agent.current(item.id));
    if (neighbors.some((item) => item.id === workspace.current.activeTabId)) switchDocument(id);
    for (const item of neighbors) removeDocument(item.id);
    tell(label("已关闭保存完毕的工程 · ", "Closed saved projects · ") + neighbors.length);
  }

  function projectIndicators(item: DocTab, title?: string) {
    const conflict = item.diskConflict && label("磁盘版本已变化", "Changed on disk");
    const dirty = isTabDirty(item) && label("有未保存更改", "Unsaved changes");
    const busy = filters.has(item.id) && label("正在处理滤镜", "Processing filter");
    return <>
      {conflict && <AlertTriangle size={13} className="doc-conflict" role="img" aria-label={conflict} data-tip={conflict} />}
      {dirty && <i className="doc-dirty" role="img" aria-label={dirty} data-tip={dirty} />}
      {busy && <LoaderCircle size={13} className="doc-filter" role="img" aria-label={busy} data-tip={busy} />}
      {title !== undefined && <span>{title}</span>}
      <DrawingBadge job={agent.drawings.get(item.id)} assigned={agent.assigned === item.id} unseen={agent.unseen.has(item.id)} />
    </>;
  }
  function projectList(): MenuItem[] {
    return state.tabs.map(item => ({
      commandId: "tab:" + item.id, text: tabTitle(item),
      detail: item.path ? openFolders.get(item.path) : label("未保存", "Unsaved"),
      description: item.path ?? undefined, icon: FileImage, checked: item.id === tabId,
      action: () => { if (item.id !== tabId) switchDocument(item.id); },
    }));
  }
  const projectListOpen = menu?.items[0]?.commandId?.startsWith("tab:") ?? false;
  const contextTab = menu?.tabTarget && state.tabs.find(item => item.id === menu.tabTarget);
  // Updating the status alone must not reset the menu's keyboard focus or scroll position.
  const projectBadges = projectListOpen || paletteOpen ? new Map(state.tabs.map(item => [
    "tab:" + item.id, <span className="project-badges">{projectIndicators(item)}</span>,
  ])) : undefined;
  function drawingActions(id: string, job: AgentDrawing): DrawingAction[] {
    if (job.kind === "playback") return [
      { text: label("立即完成作画", "Finish drawing now"), icon: SkipForward, action: job.skip },
      { text: label("取消本次作画，保留原图", "Cancel drawing and keep original"), icon: X, action: () => agent.cancel(id, job) },
    ];
    const empty = !job.info.opCount;
    return [
      { text: label("应用并结束", "Apply and finish"), icon: Check, disabled: empty, action: () => keepAgentStream(job) },
      { text: empty ? label("停止作画", "Stop drawing") : label("停止并保留草稿", "Stop and keep draft"),
        icon: Square, action: () => agent.interrupt(id, job) },
      { text: label("丢弃草稿，保留原图", "Discard draft and keep original"), icon: Trash2, disabled: empty, action: () => agent.cancel(id, job) },
    ];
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
          .then(() => tell(label("已复制作画指令 · ", "Copied instructions · ") + tabTitle(current), false, { tabId: id }))
          .catch(error => tell(errorMessage(error), true, { tabId: id }));
      } },
    ] : [];
    if (job) agentOptions.push(...drawingActions(id, job));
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

  async function protectAll() {
    // A discarded stream can still be removing its archive after the tab closed.
    if (!await agent.waitForDiscards()) return;
    const approved = new Map<string, DocTab>();
    let answered = 0;
    function nextPrompt() {
      // A queued save may already have resolved a tab without a prompt.
      const remaining = workspace.current.tabs.filter(item => !approved.has(item.id) && (isTabDirty(item) || item.diskConflict)).length;
      const total = answered + remaining;
      return { index: ++answered, total };
    }
    for (const item of workspace.current.tabs) {
      const latest = await protect(item.id, nextPrompt);
      if (!latest) return;
      approved.set(item.id, latest);
    }
    if (!settle()) return;
    if (workspace.current.tabs.some(item => !stillApproved(approved.get(item.id)))) {
      tell(label("关闭期间又收到更改，工程仍保持打开。", "Changes arrived while closing. Keeping projects open."));
      return;
    }
    return workspace.current.tabs;
  }

  function requestQuit() {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modalRef.current) return;
    if (macro) {
      // Use the editor's own unsaved-action and between-files stop handling.
      macroCloseRequest.current?.();
      return;
    }
    if (!settle()) return;
    closeState.current.quitting = true;
    agent.interruptAll();
    if (runtime && settingsRef.current.recoveryIntervalSec) recoveryTick();
    let closed = false;
    void (async () => {
      const tabs = await protectAll();
      if (!tabs || !await finishSession(tabs)) return;
      await getCurrentWindow().destroy();
      closed = true;
    })().catch(fail).finally(() => endQuit(closed));
  }

  async function recover(ids: string[], discard: boolean, versions: Record<string, number>) {
    let activeId: string | undefined;
    const errors = new Map<string, string>();
    for (const id of ids) {
      const snapshot = recoverySnapshots.find(item => item.docId === id);
      if (!snapshot) continue;
      const newest = snapshot.version ?? 0;
      const version = versions[id] ?? newest;
      // An older version is a branch. Its saves, autosave rotation and closing
      // must never write to or clear the newer recovery archives.
      const keepSource = !discard && !snapshot.path && version !== newest;
      try {
        if (discard) {
          if (!snapshot.path) await bridge.clearRecoverySnapshot(id);
        } else {
          if (snapshot.path) await openFile(snapshot.path, undefined, { allowPreview: false });
          else {
            const { doc: recovered, ownedId } = await bridge.openRecoverySnapshot(id, version, !keepSource);
            const suffix = (id.startsWith("agent-") ? label(" · Agent 草稿", " · Agent draft") : "")
              + (keepSource ? label(" · 较早 ", " · Earlier ") + version : "");
            addDocument(pointCopy(recovered, suffix, snapshot.sourcePath), null, true, ownedId);
            tell(label("已恢复为未保存副本 · ", "Recovered as an unsaved copy · ") + recovered.name);
          }
          const saved = lastSession.find(item => item.id === id);
          const opened = tab();
          if (saved && opened) {
            patchTab(opened.id, item => restoreView(item, saved));
            if (saved.active) activeId = opened.id;
          }
        }
        if (!keepSource) setRecoverySnapshots((previous) => previous.filter(({ docId }) => docId !== id));
      } catch (error) { errors.set(id, [snapshot.name, errorMessage(error)].filter(Boolean).join(" · ")); }
    }
    if (activeId && tab(activeId)) switchDocument(activeId);
    if (!errors.size) setModal(null);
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
    function changed() {
      if (!settle()) return true;
      if (!nativeDialogRef.current && !writingPaths.current.size && tabs.length === workspace.current.tabs.length
        && tabs.every(stillApproved)) return false;
      tell(label("关闭期间工程已变化，已保留工作区。", "The workspace changed and was kept open."));
      return true;
    }
    if (changed()) return false;
    closeState.current.finalizing = true;
    setFinalizing(true);
    // A cancelled quit must keep the whole recovery history, including older
    // versions that a fresh autosave cannot recreate.
    let retried = false;
    async function confirmPreferences() {
      for (;;) {
        const pending = settingsWrites.current;
        const error = await pending;
        if (pending !== settingsWrites.current) continue;
        if (changed()) return false;
        if (!error) return true;
        if (!retried) {
          retried = true;
          persistSettings(settingsRef.current);
          continue;
        }
        if (!await confirmDialog(label("偏好设置仍未保存，是否继续关闭？\n", "Preferences could not be saved. Continue closing?\n") + error,
          { title: label("偏好设置", "Preferences"), kind: "warning", okLabel: label("继续关闭", "Continue closing"),
            cancelLabel: label("取消", "Cancel") })) return false;
        if (pending === settingsWrites.current) return !changed();
      }
    }
    if (!await confirmPreferences()) return false;
    const approvedSettings = settingsWrites.current;
    recoveryWrites.current.clear();
    const removed = await Promise.all(tabs.map(async ({ id }) => {
      try {
        await bridge.clearRecoverySnapshot(id);
        resolveIssues(id, "recoveryCleanup");
        return true;
      } catch (error) {
        tell(errorMessage(error), true, { tabId: id, source: "recoveryCleanup" });
        return false;
      }
    }));
    if (changed() || removed.includes(false)) return false;
    if (settingsWrites.current !== approvedSettings && !await confirmPreferences()) return false;
    if (recoveryReady) rememberSession(true);
    return true;
  }

  function endQuit(closed: boolean) {
    // Keep timers and native file drops suspended until the webview goes away.
    // A late tick must not repopulate the session we just finished clearing.
    if (closed) return;
    const { finalizing } = closeState.current;
    closeState.current.quitting = false;
    closeState.current.finalizing = false;
    setFinalizing(false);
    // Some archives may already have been removed before another one failed.
    if (finalizing && runtime && settingsRef.current.recoveryIntervalSec) recoveryTick();
    showNextMap();
  }

  function recoveryTick() {
    if (closeState.current.finalizing) return;
    if (recoveryReady) rememberSession();
    for (const item of workspace.current.tabs) {
      if ((!isTabDirty(item) && !item.diskConflict) || recoveryWrites.current.get(item.id) === item.revision) continue;
      void saveTabRecovery(item).catch(error => {
        const current = tab(item.id);
        if (current && (isTabDirty(current) || current.diskConflict) && !recoveryWrites.current.has(item.id)) {
          tell(errorMessage(error), true, { tabId: item.id, source: "recovery" });
        }
      });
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
    if (!silent) {
      if (startupUpdateTimerRef.current !== null) {
        window.clearTimeout(startupUpdateTimerRef.current);
        startupUpdateTimerRef.current = null;
      }
      setUpdateState({ kind: "checking" });
      showModal({ kind: "update" });
    }
    // A foreground request can join a startup check without starting another download or losing its result.
    if (updateCheckRef.current) {
      if (!silent) updateCheckRef.current.foreground = true;
      return;
    }
    const check = { foreground: !silent };
    updateCheckRef.current = check;
    try {
      await ensureInstallInfo();
      const found = await checkForUpdate(silent ? 10_000 : 15_000);
      if (found) {
        replacePendingUpdate(found);
        if (check.foreground) setDismissedUpdateVersion(found.version);
        setUpdateState({
          kind: "available",
          version: found.version,
          currentVersion: found.currentVersion,
          date: found.date,
          body: found.body,
        });
      } else {
        replacePendingUpdate(null);
        setUpdateState(check.foreground ? { kind: "upToDate" } : { kind: "idle" });
      }
    } catch (error) {
      if (check.foreground) {
        setUpdateState({
          kind: "error",
          message: friendlyUpdateError(error, settingsRef.current.locale === "en-US"),
        });
      }
    } finally {
      updateCheckRef.current = null;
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
    if (!settle()) return;
    closeState.current.quitting = true;
    agent.interruptAll();
    if (runtime && settingsRef.current.recoveryIntervalSec) recoveryTick();
    let installed = false;
    try {
      const tabs = await protectAll();
      if (!tabs) {
        setModal(current => current ?? { kind: "update" });
        return;
      }
      setModal({ kind: "update" });
      setUpdateState({ kind: "downloading", version: update.version, progress: INITIAL_DOWNLOAD_PROGRESS });
      await downloadUpdate(update, (progress) => {
        setUpdateState({ kind: "downloading", version: update.version, progress });
      });
      if (!await finishSession(tabs)) {
        setUpdateState({ kind: "error", message: label("工程未安全关闭，已中止安装更新。", "Projects could not be closed safely. Update installation cancelled.") });
        return;
      }
      setUpdateState({ kind: "installing", version: update.version });
      await installUpdateAndRestart(update);
      installed = true;
    } catch (error) {
      setUpdateState({
        kind: "error",
        message: friendlyUpdateError(error, settingsRef.current.locale === "en-US"),
      });
      setModal({ kind: "update" });
    } finally {
      endQuit(installed);
    }
  }

  async function openReleaseLink(url?: string) {
    try {
      if (runtime) await bridge.openReleasesPage(url);
      else window.open(url ?? "https://github.com/Bytehaven-dev/PixelPen/releases/latest", "_blank", "noopener,noreferrer");
      resolveIssues(null, "release");
    } catch (error) {
      const message = errorMessage(error) || label("打开发布页失败。", "Could not open releases.");
      tell(message, true, { tabId: null, source: "release" });
      return message;
    }
  }

  async function reloadTabFromDisk(targetTabId: string, path: string, review?: { version: string; revision: number }) {
    await enqueueFile(targetTabId, async () => {
      const current = tab(targetTabId);
      if (!current?.path || pathKey(current.path) !== pathKey(path)) return;
      if (!review && (isTabDirty(current) || current.diskConflict || agent.current(targetTabId))) {
        // A watcher notification can arrive after the user has already reloaded
        // or saved this version. Check the queued tab without replacing edits.
        if (!current.diskVersion || (await bridge.inspectProjectTarget(path)).diskVersion !== current.diskVersion) {
          flagConflict(targetTabId, path);
        }
        return;
      }
      const { doc: reloaded, diskVersion } = await bridge.openProjectFile(path);
      if (!review && diskVersion && diskVersion === current.diskVersion) return;
      if (targetTabId === workspace.current.activeTabId) settle();
      const latest = tab(targetTabId);
      if (!latest) return;
      if (latest.revision !== current.revision || (!review && (isTabDirty(latest) || latest.diskConflict || agent.current(targetTabId)))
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
        updateWorkspace((previous) => markSaved(previous, targetTabId, { revision: after.revision, path, diskVersion }));
        resolveIssues(targetTabId, "save", "reload", "recovery");
        clearRecovery(targetTabId);
      }
      tell(label("已从磁盘重新加载 · ", "Reloaded from disk · ") + basename(path), false, { tabId: targetTabId });
    });
  }

  const [agentReadOnly, setAgentReadOnly] = useState(false);
  const agentReadOnlyRef = useRef(false);
  const waitingForDemoInk = useRef(new Set<string>());
  const pendingEditTab = useRef<string | null>(null);
  pendingEditTab.current = draft || documentDraft || floating || opacityDraft || referenceDraft || modal ? tabId : null;

  function tryAgentDrawing() {
    if (agentReadOnlyRef.current) return;
    closeModal();
    const id = crypto.randomUUID();
    const name = label(...sampleNames.potion);
    addDocument(freshDocument(name, 32, 32), null, false, id);
    waitingForDemoInk.current.add(id);
    void bridge.agentDrawingDemo(id, name).catch(error => {
      if (!tab(id)) return;
      // Only remove a pristine placeholder. A partial stream may already have a recovery draft.
      if (waitingForDemoInk.current.has(id) && !agent.current(id) && !fileQueues.current.has(id)
        && pendingEditTab.current !== id && !nativeDialogRef.current && !closeState.current.quitting) {
        if (workspace.current.activeTabId === id && !floatRef.current) view.current?.settle();
        const item = tab(id);
        if (item && !item.path && !item.revision && !isTabDirty(item)
          && !(workspace.current.activeTabId === id && floatRef.current)) removeDocument(id);
      }
      if (!String(error).includes("CANCELLED")) {
        tell(label("Agent 试画失败", "Agent demo failed") + " · " + errorMessage(error), true, { tabId: tab(id) ? id : null });
      }
    }).finally(() => waitingForDemoInk.current.delete(id));
  }

  function commitAgentDrawing(snapshot: DocTab, nextDoc: PixelDocument, name: string, streamTarget?: StreamDrawing["target"]) {
    const beforeDoc = currentDoc(snapshot);
    const ok = editDocument(before => {
      // Keep the user's view when a stream finishes or they navigated during
      // playback. A structural batch may also have moved or removed the cell.
      if (streamTarget || before.activeFrame !== snapshot.activeFrame || before.activeLayer !== snapshot.activeLayer) {
        const frameId = before.frames[before.activeFrame].id;
        const layerId = before.layers[before.activeLayer].id;
        const frame = nextDoc.frames.findIndex(entry => entry.id === frameId);
        const layer = nextDoc.layers.findIndex(entry => entry.id === layerId);
        nextDoc = { ...nextDoc, activeFrame: frame < 0 ? nextDoc.activeFrame : frame,
          activeLayer: layer < 0 ? nextDoc.activeLayer : layer };
      }
      // Opposing strokes can cancel out. Compare the full document, including cel links.
      return reuseMacroResult(before, nextDoc);
    }, snapshot.id, name, after => {
      const initialId = beforeDoc.frames[streamTarget?.activeFrame ?? snapshot.activeFrame].id;
      agentReviews.current.set(snapshot.id, { before: beforeDoc, after, name, initialId });
    });
    if (!ok) throw new Error("EDIT_REJECTED: The editor could not apply this operation.");
    const revision = tab(snapshot.id)!.revision;
    if (revision !== snapshot.revision) {
      if (workspace.current.activeTabId !== snapshot.id) {
        agent.completed(snapshot.id);
      } else if (!streamTarget) {
        tell(shortcutTitle(label("Agent 作画完成，可撤销", "Agent finished drawing. Undo"), "undo"));
      }
    }
    return revision;
  }

  function retainAgentDraft(job: StreamDrawing) {
    if (!job.info.opCount) return;
    waitingForDemoInk.current.delete(job.target.id);
    const item = tab(job.target.id);
    const draft = { docId: job.recoveryId, name: job.strokes.preview.name, sourceTabId: job.target.id,
      sourcePath: item?.path ?? undefined, modifiedAtMs: Date.now() };
    draftsDuringScan.current?.add(draft.docId);
    setRecoverySnapshots(old => [draft, ...old.filter(row => row.docId !== draft.docId)]);
    // Show the latest draft immediately. Only enrich this exact entry, since
    // it may have been recovered or discarded while the directory was read.
    void bridge.listRecoverySnapshots().then(rows => {
      const saved = rows.find(row => row.docId === draft.docId);
      if (!saved) return;
      const { version, modifiedAtMs, previous } = saved;
      setRecoverySnapshots(old => old.map(row => row === draft ? { ...row, version, modifiedAtMs, previous } : row));
    }).catch(() => { /* Keep the last accepted draft accessible if listing fails. */ });
  }

  function manualEditPending(id: string) {
    return id === workspace.current.activeTabId && (!!floatRef.current || !!view.current?.hasPendingEdit?.());
  }

  // Runs within the same per-tab file queue as every step. Do not queue another
  // save here or trigger export profiles, native dialogs or focus changes.
  async function finishAgentStream(snapshot: DocTab, job: StreamDrawing, idle = false) {
    const { id, path, diskVersion } = snapshot;
    let autosave: StreamSave = { kind: "none" };
    if (!job.info.opCount) {
      job.retire();
      return { revision: snapshot.revision, autosave };
    }
    if (manualEditPending(id)) {
      job.interrupt();
      throw new Error("BUSY: Finish the manual edit before applying Agent strokes.");
    }
    const writeProject = canSaveAgentProject(snapshot, idle);
    const revision = commitAgentDrawing(snapshot, job.strokes.preview, job.info.label, job.target);
    job.retire();
    const committed = tab(id)!;
    if (revision !== snapshot.revision) {
      let problem: string | undefined;
      if (writeProject && path && diskVersion) {
        const point = committed.history.point;
        try {
          const version = await persistProject(id, path, currentDoc(committed), diskVersion);
          void bridge.markSelfSavedPath(path).catch(() => {});
          updateWorkspace(state => markSaved(state, id, { doc: committed.doc, revision, point, path, diskVersion: version }));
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
          // This backup already belongs to the open tab, even during a slow startup scan.
          draftsDuringScan.current?.add(id);
          await saveTabRecovery(committed);
          patchTab(id, item => item.revision === revision ? { ...item, agentRecoveryRevision: revision } : item);
          autosave = { kind: "recovery", recoveryId: id, error: problem };
        } catch (error) {
          retainAgentDraft(job);
          autosave = { kind: "draft", recoveryId: job.recoveryId, error: errorMessage(error) };
        }
      }
      if (autosave.error) {
        const retained = autosave.kind === "draft"
          ? label("工程未写入，已保留 Agent 草稿", "Project not saved. Agent draft retained")
          : label("工程未写入，已保留恢复副本", "Project not saved. Recovery copy retained");
        const cause = problem && problem !== autosave.error ? problem + " · " + autosave.error : autosave.error;
        tell(retained + " · " + cause, true, { tabId: id, source: "save" });
      } else if (workspace.current.activeTabId === id && tab(id)?.revision === revision) {
        tell(idle ? shortcutTitle(label("作画已结束，进度已暂存，可撤销", "Drawing ended after inactivity. Progress backed up. Undo"), "undo")
          : autosave.kind === "project" ? shortcutTitle(label("Agent 作画已保存，可撤销", "Drawing saved. Undo"), "undo")
            : shortcutTitle(label("已暂存恢复副本，保存工程", "Recovery copy retained. Save project"), "save"));
      }
    }
    if (autosave.kind !== "draft") {
      await bridge.clearRecoverySnapshot(job.recoveryId).catch(error => tell(errorMessage(error), true, { tabId: id, source: "recovery" }));
    }
    return { revision, autosave };
  }

  function keepAgentStream(expected: StreamDrawing, idle = false) {
    const id = expected.target.id;
    void enqueueFile(id, async () => {
      const item = tab(id);
      const current = agent.current(id, expected);
      if (!item || !current || (idle && current !== expected) || agentReadOnlyRef.current || closeState.current.quitting || closeState.current.closing === id) return;
      const job = validateStream(current, expected.streamId, item);
      await finishAgentStream(item, job, idle);
    }).catch(error => tell(errorMessage(error), true, { tabId: id }));
  }

  async function handleAgentOpRequest(payload: bridge.AgentRequest) {
    const { requestId, path, tabId, expectedRevision, readOnly, step, streamId } = payload;
    // Resolve exactly once, before queuing. Focus and pin changes apply only to future requests.
    const target = resolveAgentTarget(workspace.current.tabs, workspace.current.activeTabId, agent.assigned, payload, pathKey);
    const matchesPath = (item: DocTab) => !path || (item.path && pathKey(item.path) === pathKey(path));
    const checkWrite = (id: string) => {
      if (readOnly) return;
      if (agentReadOnlyRef.current) throw new Error("READ_ONLY: Live editing is disabled in the Agent hub.");
      // A live request never owns pointer capture. Neither validation nor an
      // asynchronous recheck may finish a stroke, sample, pan or selection.
      if (step?.action !== "cancel" && step?.action !== "interrupt" && manualEditPending(id)) {
        throw new Error("BUSY: Finish the manual edit before applying Agent strokes.");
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
        const latest = checkedTab(target.id, expectedRevision);
        // A save or inspection can queue begin while the user browses other cells.
        // Pin only the view on the same revision, keeping any new Save As paths.
        const snapshot = step?.action === "begin" && latest.revision === target.revision
          ? { ...latest, activeFrame: target.activeFrame, activeLayer: target.activeLayer } : latest;
        const currentJob = agent.current(snapshot.id);
        const previous = streamId ? validateStream(currentJob, streamId, snapshot, step?.seq) : undefined;
        if (!readOnly && currentJob && !previous) throw new Error("BUSY: This tab is already drawing.");
        checkWrite(snapshot.id);
        // A save through the project manager can rebase assets without an edit.
        // The first append can arrive after the user moves to another cell.
        // Keep the begin target even for an empty stream, but use the latest
        // attachment paths if Save As ran before that first stroke.
        const beforeDoc = previous?.info.opCount ? previous.strokes.preview
          : previous ? currentDoc({ ...snapshot, activeFrame: previous.target.activeFrame, activeLayer: previous.target.activeLayer })
          : currentDoc(snapshot);
        if (!readOnly && snapshot.id === workspace.current.activeTabId) setPlaying(false);
        const checkSnapshot = () => {
          checkedTab(snapshot.id, snapshot.revision);
          if (previous && agent.current(snapshot.id) !== previous) throw new Error("CANCELLED: Stream closed during this step.");
          checkWrite(snapshot.id);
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
            if (count) {
              waitingForDemoInk.current.delete(snapshot.id);
              resolveIssues(snapshot.id, "agent");
              autosave = { kind: "draft", recoveryId: job.recoveryId };
            }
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
    void reloadTabFromDisk(match.id, payload.path).catch((error) => {
      flagConflict(match.id, payload.path);
      tell(errorMessage(error), true, { tabId: match.id, source: "reload" });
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
    function useStartupSettings(next: Settings, stored = next) {
      if (stopped) return;
      publishSettings(next);
      savedSettings.current = { local: next, stored };
      setTool(resolveTool(next.lastTool));
      settingsWritable.current = true;
      if (runtime && next.autoCheckUpdates && !startupUpdateScheduledRef.current) {
        startupUpdateScheduledRef.current = true;
        startupUpdateTimerRef.current = window.setTimeout(() => {
          startupUpdateTimerRef.current = null;
          if (!stopped && settingsRef.current.autoCheckUpdates) void lifecycle.current.runUpdateCheck(true);
        }, 4000);
      }
    }
    function settingsReadFailed(error: unknown) {
      if (stopped) return;
      settingsWritable.current = false;
      tell(label("无法读取设置，偏好更改仅在本次有效。", "Could not read settings. Changes apply only to this session.")
        + " " + errorMessage(error), true, { tabId: null });
    }
    if (!runtime) {
      try {
        const saved = localStorage.getItem("pixelpen.settings");
        useStartupSettings(normalizedSettings(saved === null ? {} : JSON.parse(saved)));
      } catch (error) { settingsReadFailed(error); }
      setSettingsLoaded(true);
      return;
    }
    settingsReady.current = bridge.loadSettings()
      .then(stored => useStartupSettings(normalizedSettings(stored), stored))
      .catch(settingsReadFailed)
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
      const paths = event.payload.paths.filter(name => OPEN_EXTENSIONS.includes(name.split(".").at(-1)?.toLowerCase() ?? ""));
      void openFiles(paths).catch(fail);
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
    // A stream may stop before the startup scan returns. Keep its live entry without opening a dialog.
    draftsDuringScan.current = new Set();
    let scan = 0;
    const paint = requestAnimationFrame(() => {
      scan = requestAnimationFrame(() => {
        void bridge.listRecoverySnapshots().then((snapshots) => {
          if (stopped) return;
          const items = recoveryItems(snapshots.filter(row => !draftsDuringScan.current?.has(row.docId)
            && !workspace.current.tabs.some(item => {
              const job = agent.current(item.id);
              return job?.kind === "stream" && job.recoveryId === row.docId;
            })), lastSession);
          if (!items.length) return;
          setRecoverySnapshots(pending => [...pending, ...items]);
          setModal((current) => current ?? { kind: "recovery" });
        }).catch((error) => { if (!stopped) fail(error); })
          .finally(() => {
            if (!stopped) { draftsDuringScan.current = null; setRecoveryReady(true); }
          });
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

  useEffect(() => {
    if (!runtime || platform !== "macos") return;
    let stopped = false;
    const notify = () => { if (!stopped) setFinderPending(true); };
    const subscription = getCurrentWindow().listen("pixelpen://finder-files", notify);
    // Subscribe before draining so a launch event cannot fall in between.
    void subscription.then(notify).catch(error => { if (!stopped) fail(error); });
    return () => {
      stopped = true;
      void subscription.then(unsubscribe => unsubscribe()).catch(() => {});
    };
  }, [platform]);

  useEffect(() => {
    if (!finderPending || finderOpening || !settingsLoaded || !recoveryReady || splashOpen || tourOpen
      || nativeDialog || finalizing || (pendingModal && pendingModal.kind !== "home")) return;
    setFinderPending(false);
    setFinderOpening(true);
    void bridge.takeFinderFiles().then(paths => {
      if (!paths.length) return;
      setModal(current => current?.kind === "home" ? null : current);
      return openFiles(paths);
    }).catch(fail).finally(() => setFinderOpening(false));
  }, [finderPending, finderOpening, settingsLoaded, recoveryReady, splashOpen, tourOpen, nativeDialog, finalizing, pendingModal]);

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
      if (!closeState.current.finalizing) rememberSession();
    }, 350);
    return () => clearTimeout(timer);
  }, [state, settingsLoaded, recoveryReady, settings.recoveryIntervalSec, recoverySnapshots]);

  useEffect(() => {
    if (runtime) return scheduleRecovery(settings.recoveryIntervalSec, () => lifecycle.current.recoveryTick());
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
    const plays = selected ? doc.metadata.tagPlays?.[selected.id] : doc.metadata.animationPlays;
    return createPlaybackPlan(doc.frames, previewLoop ?? selected, previewLoop ? undefined : plays);
  }, [playing, doc?.frames, doc?.tags, doc?.metadata.tagPlays, doc?.metadata.animationPlays, editor?.timelineTag, previewLoop]);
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
  const floatDraft = useMemo(() => {
    if (!doc || !floating || floating.target.pixels.length !== doc.width * doc.height * 4) return;
    return previewFloating(floating.target.pixels, doc.width, doc.height, floating.image, { cut: floating.cut });
  }, [floating?.target, floating?.image, floating?.cut, doc?.width, doc?.height]);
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
      ? transformReferenceLayer(renderingDoc, referenceDraft.id, { x: referenceDraft.x, y: referenceDraft.y }) : renderingDoc;
    const pixels = refImages?.size ? compositeFrame(withReferenceDraft, frame, { ...options, referenceImages: refImages }) : diffuse;
    return { pixels, diffuse };
  }, [rawDoc, frame, variant, blank, visual?.target, visual?.pixels, visual?.dirty, visual?.previous, documentDraft, opacityDraft,
    referenceDraft, refImages, basePixels, baseVisual, preparedStroke]);
  useLayoutEffect(() => {
    precedingPreview.current = rendered.preview ?? null;
    if (committedStroke.current?.doc === rawDoc) committedStroke.current = null;
  }, [rawDoc, rendered]);

  const lightingScene = editor?.pbr && (editor.pbr.previewLighting || (active?.splitView.enabled && active.splitView.lightingPreview))
    ? editor.pbr.scene : undefined;
  const lightingInk = useAgentFrame(lightingScene ? drawing : undefined, doc, frame, variant);
  const materialFrame = useMemo(() => {
    if (!rawDoc) return null;
    if (lightingInk) return readMaterialFrame(lightingInk.doc, lightingInk.frame, lightingInk.pixels);
    const result = readMaterialFrame(rawDoc, frame, rendered.diffuse);
    return visual?.target.channel && visual.target.frameId === rawDoc.frames[frame].id
      ? { ...result, [visual.target.channel]: visual.pixels } : result;
  }, [rawDoc, frame, rendered.diffuse, visual?.target, visual?.pixels, lightingInk]);
  const lit = usePbrPixels(materialFrame, doc?.width ?? 1, doc?.height ?? 1, lightingScene);
  const material = target?.channel ? materialFrame?.[target.channel] ?? target.pixels : null;
  const materialColor = editor?.pbr ? getPbrBrushColor(editor.pbr) : null;
  const brushFg = materialColor ? formatColor(packRgba(...materialColor)) : fg;
  const motionTarget = doc && editor?.motion.visible ? validateMotionTracking(doc, editor.motion).target : null;
  const motionRange = previewLoop ?? doc?.tags.find(({ id }) => id === editor?.timelineTag);
  const readMotion = useMemo(() => rawDoc && motionTarget ? createMotionPathReader(rawDoc, motionTarget) : null,
    [rawDoc, motionTarget]);
  const motionNodes = useMemo(() => readMotion?.(frame, editor?.motion.radius, motionRange) ?? [],
    [readMotion, frame, editor?.motion.radius, motionRange]);
  function commitMotionNode(node: MotionNode) {
    if (!active || !doc || !motionTarget || !matchesEditTarget(tab(), active)) return;
    const title = label("移动轨迹节点", "Move motion node");
    if (motionTarget.kind === "socket") {
      editDocument(base => moveMotionNode(base, motionTarget, node), tabId, title);
      return;
    }
    const visible = planMotionMove(doc, motionTarget, node);
    if (!visible) return;
    if (visible.hidden.length || visible.clippedPixels || visible.overBudget) {
      const all = visible.hidden.length ? planMotionMove(doc, motionTarget, node, true) : undefined;
      showModal({ kind: "motionMove", frame: node.frameIndex, visible, all });
    } else editDocument(base => applyPositionPlan(base, visible), tabId, title);
  }
  const frameTimes = useMemo(() => getFrameStartTimes(doc?.frames ?? []), [doc?.frames]);
  const diffMode = frameDiffMode(!!editor?.frameDiff, rawDoc?.frames.length ?? 0, playing,
    !!editor?.pbr?.previewLighting, !!target?.channel);
  const frameDiffData = useMemo(() => {
    if (diffMode !== "visible" || !rawDoc) return null;
    const prevIndex = previousFrameIndex(frame, rawDoc.frames.length);
    if (prevIndex < 0) return null;
    const prevPixels = frameCache?.pixels(prevIndex) ?? compositeFrame(rawDoc, prevIndex, { variantId: variant, forExport: true });
    return computeFrameDiff(rendered.diffuse, prevPixels, rawDoc.width, rawDoc.height);
  }, [diffMode, rawDoc, frame, variant, rendered.diffuse, frameCache]);
  const previewSource = useMemo(() => doc ? {
    doc, original: baseVisual, display: setDialogPixels,
    options: { variantId: variant, referenceImages: refImages, forExport: !refImages?.size },
  } : undefined, [doc, baseVisual, variant, refImages]);
  const displayPixels = dialogPixels ?? (rendered.pixels === blank ? null : rendered.pixels);

  // Popup callbacks can outlive the frame on which the menu was opened.
  function checkPixelCommand() {
    if (!active) return false;
    if (playing) setPlaying(false);
    if (view.current?.pendingSelection?.() === "incomplete") {
      tell(label("请先完成选区，再执行此操作。", "Finish the selection before using this command."));
      return false;
    }
    if (matchesEditTarget(tab(), active) && currentChannel.current === paintChannel) return true;
    tell(label("编辑目标已变化，请核对当前帧和图层后重试。", "The target changed. Check the current frame and layer, then try again."));
    return false;
  }

  function clipboardImage(useAll = true) {
    const edit = floatRef.current;
    if (edit) return { image: edit.image, selected: edit.cut, target: edit.target };
    // Finishing a stroke or curve can allocate a cel or replace its pixels.
    // Read the settled selection and target together, before starting a transform.
    view.current?.settle();
    const item = tab();
    if (!item || item.id !== tabId) return null;
    const doc = currentDoc(item);
    const target = paintTargetFor(doc, paintChannel, blank);
    const selected = item.selection ?? (useAll ? rectangleSelection(fullCanvas(doc), doc.width, doc.height) : null);
    if (!target || !selected?.bounds.w) return null;
    const image = extractFloating(target.pixels, doc.width, doc.height, selected);
    return image ? { image, selected, target } : null;
  }

  const internalClipboard = useRef<(RgbaImage & { mask: Uint8Array }) | null>(null);
  function removeClipboardSource(source: ClipboardSource, paint: PaintTarget, float: FloatingEdit | null, id: string) {
    const item = tab(id);
    if (!item || paint.alphaLock || floatRef.current !== float) return false;
    if (!source.selected) {
      if (float) setFloat(null);
      return true;
    }
    const { width, height } = item.doc;
    if (paint.pixels.length !== width * height * 4) return false;
    const outside = translateFloating(source.image, width - source.image.bounds.x, 0);
    const next = commitFloating(paint.pixels, width, height, outside, { cut: source.selected });
    if (!commitPaint(paint, next.pixels, id)) return false;
    if (float) setFloat(null);
    return true;
  }

  function copy(cut: boolean) {
    if (!checkPixelCommand()) return;
    const current = floatRef.current, id = tabId;
    // End the drag being cut. A new drag owns the float even before its first move.
    if (cut && current && view.current?.hasPendingEdit?.()) view.current.settle("pointer");
    const source = clipboardImage();
    const expected = tab();
    if (!source || !expected || expected.id !== id || (cut && source.target.alphaLock)) return;
    const { image, target: paint } = source;
    const { w: width, h: height } = image.bounds;
    internalClipboard.current = { pixels: image.pixels, mask: image.mask, width, height };
    void (async () => {
      if (runtime) await writePixels(image.pixels, width, height);
      // A new stroke can still be using the source buffer before its revision changes.
      if (cut && (!matchesEditTarget(tab(), expected) || currentChannel.current !== paintChannel
        || view.current?.pendingSelection?.() || view.current?.hasPendingEdit?.()
        || !removeClipboardSource(source, paint, current, id))) {
        tell(label("目标已变化或受保护，已复制像素，未移除原图。", "The target changed or is protected. Pixels were copied and the original was kept."), true, { tabId: id });
        return;
      }
      tell(cut ? label("已剪切像素", "Cut pixels") : label("已复制像素", "Copied pixels"), false, { tabId: id });
    })().catch(error => tell(errorMessage(error), true, { tabId: id }));
  }

  function clearPixels() {
    if (!checkPixelCommand()) return;
    const source = clipboardImage();
    if (source) removeClipboardSource(source, source.target, floatRef.current, tabId);
  }

  function paste() {
    if (!target || target.alphaLock || !checkPixelCommand() || !settle()) return;
    const expected = tab();
    if (!expected || expected.id !== tabId) return;
    void (async () => {
      const copied = internalClipboard.current;
      let data: RgbaImage | null = copied;
      if (runtime) {
        try { data = await readPixels(); } catch (error) { if (!data) throw error; }
      }
      const latest = tab();
      if (!data || !latest || !matchesEditTarget(latest, expected) || currentChannel.current !== paintChannel
        || floatRef.current || view.current?.hasPendingEdit?.() || view.current?.pendingSelection?.() || modalRef.current) return;
      const doc = currentDoc(latest);
      if (doc.width * doc.height * 4 !== blank.length) return;
      const destination = paintTargetFor(doc, paintChannel, blank);
      if (!destination || destination.alphaLock || destination.frameId !== target.frameId || destination.layerId !== target.layerId) return;
      if (data.width > MAX_SIDE || data.height > MAX_SIDE) throw new Error(label("剪贴板图像超过 1024 × 1024 像素。", "Clipboard image exceeds 1024 × 1024 pixels."));
      const box = latest.selection?.bounds;
      const origin = box?.w ? { x: box.x, y: box.y } : {
        x: Math.floor((doc.width - data.width) / 2), y: Math.floor((doc.height - data.height) / 2) };
      const image = createFloatingSelection(data.pixels, data.width, data.height, origin);
      // Native clipboards return RGBA only. Restore coverage only for an exact match.
      if (copied && copied.width === data.width && copied.height === data.height
        && samePixelBuffer(copied.pixels, data.pixels)) image.mask = copied.mask;
      setPlaying(false);
      setFloat({ image, target: destination, cut: null });
      view.current?.focus();
    })().catch(fail);
  }


  function changeMetadata(metadata: GameMetadata, title?: string) {
    editDocument((doc) => ({ ...doc, metadata }), tabId, title);
  }

  function selectEngineAnnotation(annotationId: string, annotation: AnnotationMode, id = tabId, reveal = false) {
    setViews(previous => {
      const view = previous[id];
      if (!view) return previous;
      const hidden = new Set(view.hidden);
      hidden.delete(annotationId);
      return { ...previous, [id]: { ...view, annotationId, annotation, annotationsVisible: reveal || view.annotationsVisible, hidden } };
    });
  }

  function locateAnnotation(annotationId: string, id = tabId, requestedFrame?: number, layerId?: string) {
    const item = tab(id);
    if (!item || workspace.current.activeTabId !== id) return;
    const { metadata, width, height, frames } = item.doc;
    const box = metadata.boxes.find(box => box.id === annotationId);
    let index = requestedFrame ?? item.activeFrame;
    let point: Point;
    if (box) {
      index = clamp(index, box.fromFrame, box.toFrame);
      point = { x: box.rect.x + box.rect.w / 2, y: box.rect.y + box.rect.h / 2 };
    } else {
      const socket = metadata.sockets.find(socket => socket.id === annotationId);
      if (!socket) return;
      // Keep inherited poses editable on this frame. Before the first key, jump to it without creating one.
      const pose = getSocketAtFrame(socket, index);
      if (!pose) index = Number(Object.keys(socket.keyframes)[0]);
      if (!frames[index]) return;
      point = pose ?? socket.keyframes[index];
    }
    changeCell(index, layerId, id, id === tabId);
    pickTool("metadata");
    selectEngineAnnotation(annotationId, box?.kind ?? "socket", id, true);
    // Preserve a fitted canvas. Recenter a zoomed/panned canvas or an off-canvas attachment.
    const { viewport } = item;
    if (viewport.zoom != null || viewport.pan.x || viewport.pan.y || point.x < 0 || point.x > width || point.y < 0 || point.y > height) {
      const scale = viewport.zoom ?? (id === tabId ? zoom : 1);
      patchTab(id, tab => ({ ...tab, viewport: { zoom: scale, pan: {
        x: (width / 2 - point.x) * scale, y: (height / 2 - point.y) * scale,
      } } }));
    }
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
    if (tab()?.id !== tabId || !settle()) return;
    const snapshot = tab();
    if (!snapshot || snapshot.id !== tabId) return;
    // Reading a source swatch is independent of paint permission and of the displayed skin.
    const doc = currentDoc(snapshot);
    const layer = doc.layers[doc.activeLayer], frameId = doc.frames[doc.activeFrame].id;
    const channel = currentChannel.current;
    const pixels = channel !== "diffuse" ? pixelsForFrame(doc, frameId, null, channel).buffer ?? blank
      : layer.kind === "raster" ? pixelsForFrame(doc, frameId, layer.id).buffer ?? blank
      : compositeFrame(doc, doc.activeFrame, { forExport: true });
    const requested = parseColor(color);
    for (let i = 0; i < pixels.length; i += 4) {
      if (packRgba(pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]) !== requested) continue;
      setSelection(wandSelection(pixels, doc.width, doc.height, { x: i / 4 % doc.width, y: Math.floor(i / 4 / doc.width) }, { contiguous: false }));
      pickTool("select");
      return;
    }
    tell(label("当前画布没有这个颜色", "Color not found on current canvas"));
  }

  function reportSkinSlots(next: PixelDocument) {
    const added = next.palette.length - (tab(tabId)?.doc.palette.length ?? next.palette.length);
    if (added > 0) tell(label(`为保留皮肤映射，已追加 ${added} 个色块。`,
      `Added ${added} ${added === 1 ? "swatch" : "swatches"} to preserve skin mappings.`), false, { tabId });
  }

  function paintColor(index: number, color: string, remapOptions?: { remap: boolean; scope: "project" | "frame" }) {
    if (remapOptions && remapOptions.remap !== editor?.liveRecolor) {
      patchEditor({ liveRecolor: remapOptions.remap });
    }
    const doRemap = remapOptions ? remapOptions.remap : Boolean(editor?.liveRecolor);
    const scope = remapOptions?.scope === "frame"
      ? { kind: "frame" as const, frameIndex: frame }
      : { kind: "project" as const };
    return editDocument((doc) => {
      const skin = doc.paletteVariants.find(({ id }) => id === variant);
      if (skin) {
        const colors = doc.palette.map((value, slot) => slot === index ? normalizedColor(color) : skin.colors[slot] ?? value);
        return upsertPaletteVariant(doc, { ...skin, colors });
      }
      if (!doRemap) return setPaletteColor(doc, index, color);
      const change = liveRecolor(doc, index, color, scope);
      return change ? applyCommand(doc, change, "after") : doc;
    }, tabId, doRemap ? label("调色板联动改色", "Live palette recolor") : undefined, reportSkinSlots);
  }

  function appendLayer(group = false) {
    if (tab()?.id !== tabId || !settle()) return;
    editDocument((doc) => {
      const selected = doc.layers[doc.activeLayer];
      const placement = { parentId: selected.kind === "group" ? selected.id : selected.parentId };
      return group
        ? addGroup(doc, label("新建图层组", "New group"), placement)
        : addLayer(doc, label("新建图层", "New layer"), placement);
    });
  }

  function flattenImage() {
    editDocument((doc) => flattenAll(doc, label("拼合图像", "Flattened image")), tabId, label("拼合图像", "Flatten image"),
      next => reportSkinSlots(next));
  }

  function runLayerCommand(command: LayerCommand, layerId = primaryId, ids = picked.ids) {
    const current = tab();
    if (!doc || !current || current.id !== tabId || current.doc.layers !== doc.layers) return;
    // Do not commit a floating edit for a disabled command. Use the settled document for the bake.
    if (!layerCommandState(doc, layerList, ids, layerId)[command] || !settle()) return;
    const snapshot = tab();
    if (!snapshot || snapshot.id !== tabId || snapshot.doc.layers !== doc.layers) return;
    setPlaying(false);
    if (command === "clip") {
      editDocument(base => toggleClippingMask(base, layerId), tabId, label("剪贴蒙版", "Clipping mask"));
      return;
    }
    if (command === "merge") {
      editDocument(base => mergeDown(base, layerId), tabId, label("向下合并", "Merge down"), next => reportSkinSlots(next));
      return;
    }
    if (command === "visible") {
      editDocument(base => mergeVisible(base, label("合并可见图层", "Merged layers")), tabId, label("合并可见图层", "Merge visible"),
        next => reportSkinSlots(next));
      return;
    }
    const { hiddenCount } = artMergePlan(snapshot.doc.layers, true);
    if (!hiddenCount) return flattenImage();
    showModal({ kind: "flatten", snapshot, hiddenCount });
  }

  function soloLayer(id: string) {
    const item = tab();
    if (!item) return;
    try {
      const result = toggleSolo(currentDoc(item), id, editor.solo);
      editDocument(() => result.doc);
      patchEditor({ solo: result.solo });
    } catch (error) { fail(error); }
  }

  function flipOrRotate(degrees: 90 | -90 | 180 | "x" | "y") {
    if (!settle()) return;
    const applied = editDocument((doc) => {
      const { width, height } = doc;
      const rotated = degrees === 90 || degrees === -90;
      const op: MetadataTransform = typeof degrees === "number" ? { kind: "rotate", degrees, width, height }
        : { kind: "flip", axis: degrees, width, height };
      const { source, buffers } = orientCanvasCels(doc, degrees, editor.pbr?.scene.invertY ?? editor.tile.invertY);
      return canvasDocument(source, rotated ? height : width, rotated ? width : height, op, buffers);
    });
    if (applied) setSelection(null);
  }

  function resize(width: number, height: number, anchor: Point) {
    if (!settle()) return false;
    return editDocument((doc) => {
      if (width === doc.width && height === doc.height) return doc;
      checkCanvasBudget(width, height, doc);
      const ids = referencedCelIds(doc);
      const offset = reframeOffset(doc, width, height, anchor);
      return canvasDocument(doc, width, height, { kind: "reframe", width: doc.width, height: doc.height,
        newWidth: width, newHeight: height, offset }, ids.map((id) => [
        id, reframePixels(doc.celStore.get(id)!, doc.width, doc.height, width, height, offset),
      ]));
    });
  }

  function cropSelection() {
    if (!selection?.bounds.w || !checkPixelCommand() || !settle("crop")) return;
    const mask = tab()?.selection;
    if (!mask?.bounds.w) return;
    editDocument((doc) => {
      const ids = referencedCelIds(doc);
      return cropDocument(doc, ids, cropToSelection(ids.map((id) => doc.celStore.get(id)!), doc.width, doc.height, mask));
    });
  }

  function applyOperation(kind: OperationKind, values: OperationValues) {
    const { a, b, mode } = values;
    if (kind !== "scale") setModal(null);
    if (kind === "template") {
      try { addTemplate(createAutoTileTemplate(mode === "blob47" ? "blob47" : "blob16", a).doc, "autotile"); }
      catch (error) { fail(error); }
      return;
    }
    if (kind !== "trim" && kind !== "scale") {
      runFilter(kind, values);
      return;
    }
    if (!settle()) return;
    const applied = editDocument((doc) => {
      const { width, height } = doc;
      if (kind === "trim") {
        const ids = referencedCelIds(doc);
        return cropDocument(doc, ids, autoTrim(ids.map((id) => doc.celStore.get(id)!), width, height, a));
      }
      const w = mode === "e2x" ? width * 2 : a, h = mode === "e2x" ? height * 2 : b;
      if (w === width && h === height) return doc;
      checkCanvasBudget(w, h, doc);
      const ids = referencedCelIds(doc);
      return canvasDocument(doc, w, h, { kind: "resize", width, height, newWidth: w, newHeight: h }, ids.map((id) => {
        const pixels = doc.celStore.get(id)!;
        return [id, (mode === "e2x" ? scaleCanvas2x(pixels, width, height) : scaleCanvasNearest(pixels, width, height, w, h)).pixels];
      }));
    });
    if (kind === "scale" && applied) setModal(null);
  }

  function op(operation: OperationKind) { showModal({ kind: "operation", operation }); }

  function inspectIsolated(remove: boolean) {
    settle();
    setPlaying(false);
    const item = tab();
    if (!item || item.id !== tabId || !target?.layerId) return;
    const input = currentDoc(item);
    const layer = input.layers[input.activeLayer];
    if (layer.id !== target.layerId || isLayerEffectivelyLocked(input.layers, input.activeLayer)) return;
    const scope = [label(`第 ${input.activeFrame + 1} 帧`, `Frame ${input.activeFrame + 1}`), layer.name,
      item.selection ? label("选区内", "Selection") : label("整层", "Entire layer")].join(" · ");
    const preview = isolatedPixelPreview(input, item.selection);
    if (!preview) { tell(scope + label(" · 未找到八邻孤点", " · No 8-way isolated pixels")); return; }
    if (!remove) {
      setSelection(preview.hits, item.id);
      pickTool("select");
      tell(scope + label(` · 已标记 ${preview.count} 个八邻孤点`, ` · Selected ${preview.count} isolated ${preview.count === 1 ? "pixel" : "pixels"}`));
    } else if (preview.locked) {
      tell(label("关联图层或透明度已锁定，无法移除孤点。", "A linked layer or its alpha is locked."));
    } else {
      showModal({ kind: "isolated", snapshot: item, preview, scope });
    }
  }

  function runFilter(kind: FilterKind, values?: OperationValues, batchScope?: BatchCelScope) {
    if (currentChannel.current !== "diffuse" || workspace.current.activeTabId !== tabId) return;
    if (!settle()) return;
    const item = tab();
    if (!item) return;
    if (filters.has(item.id)) {
      tell(label("此工程的滤镜仍在运行，请稍候或先取消滤镜。", "A filter is running. Wait for it or cancel it first."));
      return;
    }
    const input = currentDoc(item);
    const scope = batchScope ?? rasterScope(values?.scope ?? "cel");
    const layer = input.layers[input.activeLayer];
    if (kind === "isoCube") {
      if (layer.kind !== "raster" || !isLayerEffectivelyVisible(input.layers, input.activeLayer)) {
        tell(label("请选择可见的光栅图层绘制等距模板。", "Select a visible raster layer for the isometric template."));
        return;
      }
      if (layer.alphaLock || isLayerEffectivelyLocked(input.layers, input.activeLayer)) {
        tell(label("请解除图层、所在组或透明度锁定后再绘制模板。", "Unlock the layer, parent group or alpha before drawing the template."));
        return;
      }
    }
    const { ids, skipped, alphaLocked } = rasterTargets(input, scope, filterAccess(kind, values?.mode));
    const createCel = kind === "isoCube" && !ids.length && !skipped;
    if (!ids.length && !createCel) {
      if (skipped) {
        tell(label("请解锁所选或关联单元格后重试。", "Unlock the selected or linked cels and retry."));
        return;
      }
      tell(label("范围内没有像素，请选择有内容的光栅层。", "No pixels in this scope. Select a raster layer with content."));
      return;
    }
    const job: RasterJob = {
      kind, values, width: input.width, height: input.height, palette: input.palette,
      mask: scope.kind === "activeCel" && kind !== "offset" && kind !== "isoCube" ? item.selection : null,
    };
    const images = createCel ? [blankPixels(input.width, input.height)] : ids.map(id => input.celStore.get(id)!);
    const reportFilter = (message: string) => tell(message, true, { tabId: item.id, source: "filter" });
    const apply = (output: Pixels[]) => {
      if (createCel) return editDocument(doc => {
        const next = writeRasterCels(doc, [{ frameIndex: input.activeFrame, layerId: layer.id, pixels: output[0] }]);
        if (next === doc) throw new Error(label("无法创建模板，请检查图层锁定和工程像素上限。",
          "Could not create the template. Check layer locks and the project pixel limit."));
        return next;
      }, item.id, label("绘制等距模板", "Draw isometric template"), undefined, reportFilter);
      const celStore = filteredCels(input, kind, ids, output, alphaLocked);
      if (celStore === input.celStore) return true;
      return editDocument(doc => ({ ...doc, celStore }), item.id,
        batchScope ? label("跨帧批量变换", "Batch cel transform") : undefined, undefined, reportFilter);
    };
    if (input.width * input.height * images.length < 65_536) {
      try {
        if (apply(images.map(pixels => applyRasterFilter(job, pixels)))) resolveIssues(item.id, "filter");
      } catch (error) { reportFilter(errorMessage(error)); }
      return;
    }
    const controller = new AbortController();
    setFilters(previous => new Map(previous).set(item.id, controller));
    setNotice(previous => previous?.tabId === item.id ? undefined : previous);
    void enqueueFile(item.id, async () => {
      const output = await runRasterJob(job, images, controller.signal);
      controller.signal.throwIfAborted();
      // A new stroke can still have the original revision. Never settle it from a worker reply.
      if (tab(item.id)?.revision !== item.revision || manualEditPending(item.id)) {
        reportFilter(label("工程已变化，已保留新编辑。请重新应用滤镜。", "Project changed. Newer edits were kept. Reapply the filter."));
        return;
      }
      if (apply(output)) {
        resolveIssues(item.id, "filter");
        tell(label("滤镜处理完成", "Filter applied"), false, { tabId: item.id });
      }
    }).catch(error => {
      if (controller.signal.aborted) tell(label("滤镜已取消", "Filter cancelled"), false, { tabId: item.id });
      else reportFilter(errorMessage(error));
    }).finally(() => setFilters(previous => {
      if (previous.get(item.id) !== controller) return previous;
      const next = new Map(previous);
      next.delete(item.id);
      return next;
    }));
  }

  function toggleWrap() {
    editDocument((doc) => {
      const enabled = !(doc.tileConfig.wrapX && doc.tileConfig.wrapY);
      return { ...doc, tileConfig: { ...doc.tileConfig, wrapX: enabled, wrapY: enabled } };
    });
  }
  function toggleTileGrid() {
    editDocument((doc) => ({ ...doc, tileConfig: { ...doc.tileConfig, showGrid: !doc.tileConfig.showGrid } }));
  }
  function toggleLight() {
    if (!doc || !editor) return;
    const pbr = editor.pbr ?? createPbrLightingView(doc.width, doc.height);
    patchEditor({ pbr: { ...pbr, previewLighting: !pbr.previewLighting } });
  }

  function selectInspector(inspector: InspectorTab) {
    if (!doc || !editor) return;
    if (inspector !== "light" && editor.pbr && editor.pbr.channel !== "diffuse") settle();
    // Panel loading must never navigate a second time or interrupt a later rename.
    if (inspector === "light" && !editor.pbr) {
      patchEditor({ inspector, pbr: createPbrLightingView(doc.width, doc.height) });
    } else patchEditor({ inspector });
  }

  function changeSplit(splitView: SplitView) {
    updateWorkspace((state) => setTabView(state, tabId, { splitView }));
    if (splitView.lightingPreview && !editor?.pbr && doc) {
      patchEditor({ pbr: createPbrLightingView(doc.width, doc.height) });
    }
  }

  async function scanProject(root: string, message?: string) {
    if (root !== hub.root) hubNavigation.current++;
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

  async function openHubProject(path: string, issue?: LintViolation, sourceId?: string) {
    const request = ++hubNavigation.current;
    const origin = workspace.current.activeTabId;
    const stillWanted = () => request === hubNavigation.current && workspace.current.activeTabId === origin;
    // A current-project result may have only a display name. Never open it as a disk path.
    const id = sourceId ?? await openFile(path, undefined, { stillWanted }).catch(error => {
      if (!stillWanted()) return;
      reportOpenFailure({ path }, error);
      setHubOpen(false);
    });
    if (!id || request !== hubNavigation.current) return;
    const item = tab(id);
    const stale = label("质检目标已变化，请重新检查。", "The inspected target changed. Run the check again.");
    if (!item) { tell(stale, true); return; }
    if (sourceId && id !== origin) switchDocument(id);
    if (workspace.current.activeTabId !== id) return;
    setHubOpen(false);
    if (!issue) return;
    const { frames, layers, metadata } = item.doc;
    const box = issue.hitboxId ? metadata.boxes.find(b => b.id === issue.hitboxId) : undefined;
    const index = issue.frameId ? frames.findIndex(f => f.id === issue.frameId) : box?.fromFrame ?? issue.frame;
    if ((index !== undefined && !frames[index]) || (issue.layerId && !layers.some(l => l.id === issue.layerId))
      || (issue.hitboxId && !box)) {
      tell(stale, true);
      return;
    }
    // Switching/opening already settled the previous canvas. The render that started the
    // request still closes over that canvas, so pass the resolved destination explicitly.
    if (box) locateAnnotation(box.id, id, index, issue.layerId);
    else if (index !== undefined) changeCell(index, issue.layerId, id, id === origin);
  }

  async function syncProject(choices: bridge.SyncChoice[], changedOnly: boolean) {
    const root = hub.root;
    if (!root || !choices.length || hub.activity !== "idle") return;
    const dirty = new Set(workspace.current.tabs.filter(t => isTabDirty(t) || t.diskConflict || agent.current(t.id)
      || t.id === workspace.current.activeTabId && (floating || draft || documentDraft)).map(t => t.path && pathKey(t.path)));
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
    if (!runtime || closeState.current.quitting || !settle()) return;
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
    if (closeState.current.quitting || !settle()) return;
    setPlaying(false);
    setSpace(false);
    void runCurrentMacro(action).then(() => tell(action.name + label(" · 已运行", " · Complete"), false, { tabId })).catch(fail);
  }

  // Native success covers all profiles. A sync followed by more transforms
  // exported an intermediate image, not necessarily the revision now visible.
  function recordMacroSync(definition: bridge.MacroDef, applied: DocTab, exported: PixelDocument) {
    if (definition.steps.at(-1)?.kind !== "syncAllProfiles" || !exported.exportProfiles.length) return;
    recordSync(applied, exported, exported.exportProfiles.map(profile => ({
      profileId: profile.id, profileName: profile.name, success: true, error: null,
    })));
  }

  async function runCurrentMacro(definition: bridge.MacroDef, preview?: PixelDocument) {
    // The confirmation retains this render's active tab, including its path
    // and profile snapshot. A queued command must never follow a later reload.
    const item = writesFiles(definition) || preview ? active : tab();
    if (!item) throw new Error(label("请先打开工程。", "Open a project first."));
    await enqueueFile(item.id, async () => {
      const snapshot = tab(item.id);
      if (!snapshot) throw new Error(label("工程已关闭。", "The project was closed."));
      if (workspace.current.activeTabId !== item.id || snapshot.revision !== item.revision
        || snapshot.doc !== item.doc || snapshot.path !== item.path || snapshot.diskVersion !== item.diskVersion
        || snapshot.activeFrame !== item.activeFrame || snapshot.activeLayer !== item.activeLayer
        || agent.current(item.id) || (writesFiles(definition) && snapshot.diskConflict)) {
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
      const applied = tab(item.id);
      if (runtime && applied) recordMacroSync(definition, applied, next);
    });
  }

  async function reviewFolderMacro(root: string, definition: bridge.MacroDef, approved?: bridge.FolderSource[]) {
    const entries = await bridge.previewFolderMacro(root, definition, approved);
    const open = new Map(workspace.current.tabs.filter(item => item.path).map(item => [pathKey(item.path!), item]));
    const syncOnly = !previewAction(definition).steps.length;
    return entries.map(entry => {
      if (entry.error) return entry;
      const loaded = open.get(pathKey(entry.path));
      const error = loaded && agent.current(loaded.id) ? label("Agent 正在作画", "Agent drawing in progress")
        : loaded && isTabDirty(loaded) ? label("有未保存更改", "Unsaved changes")
        : loaded && (loaded.diskConflict || loaded.diskVersion !== entry.diskVersion) ? label("磁盘版本已变化", "Disk version changed")
        : syncOnly && !entry.outputs.length ? label("无导出预设", "No export profiles") : null;
      return error ? { ...entry, error } : entry;
    });
  }

  async function runFolderMacro(root: string, definition: bridge.MacroDef, reviewed: bridge.FolderMacroEntry[], signal: AbortSignal,
    onReport?: (report: FolderMacroReport) => void) {
    const checked = await reviewFolderMacro(root, definition, reviewed.map(({ path, diskVersion }) => ({ path, diskVersion })));
    if (!matchesFolderPlan(reviewed, checked)) {
      throw new Error(label("批处理范围或输出已变化，请重新预览。", "Batch scope or outputs changed. Review again."));
    }
    const modifies = previewAction(definition).steps.length > 0;
    const entries: FolderMacroOutcome[] = checked.map(({ path, relativePath }) => ({
      path, relativePath, status: "notRun", original: "unchanged",
    }));
    for (const [index, entry] of checked.entries()) {
      if (signal.aborted) break;
      const { path, diskVersion: reviewedVersion } = entry;
      const outcome = entries[index];
      try {
        const id = workspace.current.tabs.find((item) => item.path && pathKey(item.path) === pathKey(path))?.id;
        async function applyFile() {
          if (signal.aborted) return;
          const loaded = id ? tab(id) : undefined;
          if (id && (!loaded?.path || pathKey(loaded.path) !== pathKey(path))) throw bridge.FILE_CHANGED;
          if (loaded && agent.current(loaded.id)) throw new Error(label("Agent 正在作画", "Agent drawing in progress"));
          if (loaded && isTabDirty(loaded)) throw new Error(label("工程有未保存更改", "Project has unsaved changes"));
          if (loaded && (loaded.diskConflict || loaded.diskVersion !== reviewedVersion)) {
            flagConflict(loaded.id, path);
            throw bridge.FILE_CHANGED;
          }
          // A rejected write may not return a disk revision. A later reload failure
          // must not erase a confirmed save or the native export error.
          if (modifies) outcome.original = "unknown";
          const { diskVersion, error } = await bridge.runFolderMacroFile(entry, definition);
          const savedProject = modifies && diskVersion !== reviewedVersion;
          outcome.original = savedProject ? "saved" : "unchanged";
          if (error) outcome.error = label("导出失败 · ", "Export failed · ") + error;
          if (savedProject && loaded) {
            try {
              const saved = await bridge.openProjectFile(path);
              const live = tab(loaded.id);
              if (saved.diskVersion !== diskVersion || !live || live.revision !== loaded.revision || live.path !== loaded.path
                || live.diskVersion !== reviewedVersion || live.diskConflict || agent.current(loaded.id)) throw bridge.FILE_CHANGED;
              const next = reuseMacroResult(currentDoc(loaded), saved.doc);
              if (!editDocument(() => next, loaded.id, definition.name)) throw new Error(label("无法载入宏结果", "Could not load macro result"));
              const tabAfter = tab(loaded.id)!;
              updateWorkspace((state) => markSaved(state, loaded.id, { doc: next, revision: tabAfter.revision, path, diskVersion }));
              resolveIssues(loaded.id, "reload");
              if (runtime) void bridge.markSelfSavedPath(path).catch(() => {});
            } catch (reason) {
              flagConflict(loaded.id, path);
              tell(errorMessage(reason), true, { tabId: loaded.id, source: "reload" });
              throw reason;
            }
          }
          if (runtime && loaded && !error) {
            const applied = tab(loaded.id);
            if (applied?.savedDoc && applied.diskVersion === diskVersion && !isTabDirty(applied) && !applied.diskConflict) {
              recordMacroSync(definition, applied, applied.savedDoc);
            }
          }
          outcome.status = error ? "failed" : "success";
        }
        if (id) await enqueueFile(id, applyFile);
        else await applyFile();
      } catch (error) {
        outcome.status = "failed";
        outcome.error = [outcome.error, errorMessage(error)].filter(Boolean).join("\n");
      }
    }
    if (hub.root === root) void scanProject(root);
    const processed = entries.filter(item => item.status !== "notRun").length;
    const progress = (processed < entries.length ? label("已停止，已处理 ", "Stopped. Processed ") : label("已处理 ", "Processed "))
      + processed + "/" + entries.length;
    if (onReport) onReport({ text: progress, entries });
    else {
      const failed = entries.find(item => item.status === "failed");
      if (failed) throw new Error(progress + " · " + failed.relativePath + " · " + failed.error);
    }
    return progress;
  }

  function captureStamp() {
    if (!checkPixelCommand()) return;
    const pending = floatRef.current?.image;
    if (pending && doc) {
      // Committing a move with all its ink outside the canvas would only erase the source.
      const { bounds, mask, pixels } = pending;
      if (!mask.some((covered, i) => {
        if (!covered || !pixels[i * 4 + 3]) return false;
        const x = bounds.x + i % bounds.w, y = bounds.y + Math.floor(i / bounds.w);
        return x >= 0 && x < doc.width && y >= 0 && y < doc.height;
      })) {
        tell(label("画布内无可捕获像素", "No pixels to capture on canvas"), false, { whileFloating: true });
        return;
      }
    }
    if (!settle()) return;
    // Landing a transform can replace the cel, allocate one, and change the selection.
    const item = tab();
    if (!item || item.id !== tabId) return;
    if (!item.selection) { tell(label("先框选要捕获的像素。", "Select the pixels to capture.")); return; }
    const live = currentDoc(item);
    let next: CapturedCustomBrush | null;
    try {
      const pixels = paintTargetFor(live, currentChannel.current, blank)?.pixels
        ?? (item.doc === active?.doc ? rendered.diffuse : compositeFrame(live, live.activeFrame, { variantId: variant, forExport: true }));
      next = captureCustomBrush(pixels, live.width, live.height, item.selection);
    } catch (error) { fail(error); return; }
    if (!next) { tell(label("选区内没有可捕获的像素。", "No pixels to capture in the selection.")); return; }
    setStamp(next);
    setSelection(null);
    pickTool("stamp");
  }

  function saveStamp(name: string) {
    if (!stamp) return;
    const saved = editDocument((doc) => {
      assertStampSize(stamp.w, stamp.h);
      if ((doc.customBrushes?.length ?? 0) >= MAX_CUSTOM_BRUSHES) return doc;
      const id = crypto.randomUUID();
      const celId = "brush_" + id;
      return { ...doc, celStore: new Map(doc.celStore).set(celId, stamp.pixels),
        customBrushes: [...doc.customBrushes ?? [], { id, name, celId, w: stamp.w, h: stamp.h,
          tintMode: (brushLibrary.tools.stamp ?? initialBrush).stampTint, spacing: (brushLibrary.tools.stamp ?? initialBrush).stampSpacing }] };
    }, tabId, label("保存印章笔刷", "Save stamp"));
    if (saved) return tab(tabId)?.revision;
  }

  function loadStamp(id: string) {
    const saved = doc?.customBrushes?.find((brush) => brush.id === id);
    const pixels = saved && doc?.celStore.get(saved.celId);
    if (!saved || !pixels) return;
    // A decoded cel can be a tiny view into the source project's entire IPC packet.
    setStamp({ w: saved.w, h: saved.h, pixels: pixels.slice() });
    patchBrush({ stampSpacing: saved.spacing, stampTint: saved.tintMode }, "stamp");
    setModal(null);
    pickTool("stamp");
  }

  function removeStamp(id: string) {
    const changed = editDocument((doc) => {
      const removed = doc.customBrushes?.find((brush) => brush.id === id);
      if (!removed) return doc;
      const customBrushes = doc.customBrushes!.filter((brush) => brush.id !== id);
      const keep = customBrushes.some(({ celId }) => celId === removed.celId) || referencedCelIds(doc).includes(removed.celId);
      const celStore = keep ? doc.celStore : new Map(doc.celStore);
      if (!keep) celStore.delete(removed.celId);
      return { ...doc, customBrushes, celStore };
    }, tabId, label("移除印章笔刷", "Remove stamp"));
    if (changed) return tab(tabId)?.revision;
  }

  function placeText(point: Point, raster: PixelTextRaster | null = textStamp) {
    if (!target || target.alphaLock) {
      tell(label("请在可写图层放置文字，并关闭 Alpha Lock。", "Place text on an editable layer with Alpha Lock off."));
      return;
    }
    if (!raster) { showModal({ kind: "pixelTextAt", point }); return; }
    let pixels = raster.pixels;
    if (raster === textStamp && textStamp.fg !== brushFg) {
      // Reuse glyphs across channels without tinting the outline or shadow.
      const color = unpackRgba(parseColor(brushFg));
      pixels = pixels.slice();
      for (let i = 0; i < raster.fill.length; i++) if (raster.fill[i]) pixels.set(color, i * 4);
    }
    setFloat({ target, cut: null, image: createFloatingSelection(pixels, raster.w, raster.h, point) });
    setPlaying(false);
    view.current?.focus();
  }

  async function openSample(kind: SampleKind, signal?: AbortSignal) {
    const sample = runtime
      ? await bridge.exampleProject(kind)
      : await (await import("./core/webSamples")).readSample(kind);
    if (signal?.aborted) return;
    addDocument(pointCopy(sample, ""), null, true);
    setHubOpen(false);
    tell(label("已打开示例副本 · 保存时请选择新位置", "Sample copy opened · Choose a new location to save"));
  }

  function createTemplate(kind: TemplateKind, customName?: string) {
    const name = customName ?? templateOptions().find(([id]) => id === kind)![1];
    const [width, height] = TEMPLATE_SIZE[kind];
    let doc = kind === "autotile" ? { ...createAutoTileTemplate("blob47", 16).doc, name }
      : freshDocument(name, width, height, settings.defaultCanvas.fps);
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
    addTemplate(doc, kind);
  }

  function addTemplate(doc: PixelDocument, kind: TemplateKind) {
    const fps = Math.min(MAX_DEFAULT_FPS, settings.defaultCanvas.fps);
    const id = addNewCanvas(doc.fps === fps ? doc : { ...doc, fps,
      frames: doc.frames.map(frame => ({ ...frame, durationMs: normalizeDurationMs(1000 / fps) })) });
    if (!layoutControls.followInspector || layout.maximize) return;
    if (kind === "autotile") patchEditor({ inspector: "tile", inspectorScroll: new Map([["tile", "autotile"]]) }, id);
    if (kind === "ui") patchEditor({ inspector: "engine", annotation: "slice9", inspectorScroll: new Map([["engine", "slice9"]]) }, id);
  }

  function dismissHome(origin: ModalState | null = modalRef.current) {
    if (origin?.kind === "home" && origin === modalRef.current) setModal(null);
  }

  function showHome() {
    if (workspace.current.activeTabId) showModal({ kind: "home" });
    else document.querySelector<HTMLButtonElement>(".project-home-action.primary")?.focus();
  }

  function showWelcome(anchor: Parameters<OpenMenu>[0]) {
    const folders = projectFolders(settings.recentFiles.map(file => file.path));
    const items: MenuItem[] = settings.recentFiles.length
      ? settings.recentFiles.map(({ path, pinned }) => ({
          text: basename(path),
          detail: folders.get(path),
          description: path,
          icon: pinned ? Pin : FileImage,
          action: () => { void openFromHistory({ path }); },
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
    setTimelineCollapsed(false);
    setAudioRequested(true);
  }

  function turnStamp(flags: TileTransform) {
    if (editor?.tiles.stamp) patchEditor({ tiles: { ...editor.tiles, stamp: transformTileStamp(editor.tiles.stamp, flags) } });
  }

  function toggleMotionPath() {
    if (!doc || !editor) return;
    const motion = toggleMotionTracking(doc, editor.motion, editor.annotationId);
    if (!motion.target) tell(label("请选择可追踪的图层或挂点。", "Select a trackable layer or socket."));
    patchEditor({ motion });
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
    // Sampling and panning can own pointer capture while the Agent keeps drawing.
    if (view.current?.cancel()) return;
    if (drawing) { agent.cancel(tabId, drawing); return; }
    if (floatRef.current) setFloat(null);
    else if (picked.ids.length > 1) patchEditor({ layerSelection: undefined });
    else if (selection) setSelection(null);
    else if (tool === "stamp") pickTool("pencil");
    else setPlaying(false);
  }

  function openPalette(mode: PaletteMode) {
    view.current?.settle("pointer");
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setSpace(false);
    setPlaying(false);
    setPaletteOpen(mode);
  }

  const keys: ShortcutActions = {
    blocked: () => Boolean(menu || modal || macro || historyAnchor || paletteOpen || nativeDialogRef.current || closeState.current.finalizing || splashOpen || tourOpen),
    available: (id) => hubOpen ? id === "projectHub"
      : id.startsWith("tool.") ? !!doc
      : id === "merge" ? layerCommands.merge : id === "clipping" ? layerCommands.clip
      : id === "groupLayers" ? layerCommands.group : id === "ungroupLayers" ? layerCommands.ungroup
      : id === "duplicateLayers" ? layerCommands.duplicate
      : id === "undo" ? canUndo : id === "redo" ? canRedo
      : id === "smallerBrush" || id === "largerBrush" ? !!doc && !!context.size && !floatRef.current
      : !id.startsWith("tile") || id === "tileGrid" || doc?.layers[layer].kind === "tilemap",
    floating: () => Boolean(floatRef.current), moving: () => (tool === "move" || editingOutline) && !!doc,
    tool, restoreAfterErase: (previous, choiceId) => {
      if (tool === "eraser" && choiceId === toolChoiceId.current) pickTool(previous, moveSelectedOnly, { focus: false });
    },
    selectTool: (next) => pickTool(toolForShortcut(next)),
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
    selectAll: () => { if (doc && dropFloat()) setSelection(rectangleSelection(fullCanvas(doc), doc.width, doc.height)); },
    deselect: () => { if (dropFloat()) setSelection(null); },
    invert: () => { if (doc && dropFloat()) setSelection(invertSelection(tab()?.selection ?? null, doc.width, doc.height)); },
    transform: () => transform("start"), cut: () => copy(true), copy: () => copy(false), paste, clear: () => clearPixels(),
    captureSprite: () => { if (doc) showModal({ kind: "sprites", capture: true }); },
    spriteLibrary: () => showModal({ kind: "sprites", capture: false }),
    undo: () => historyStep(false), redo: () => historyStep(true), layer: () => appendLayer(),
    groupLayers: () => layerAction("group"), ungroupLayers: () => layerAction("ungroup"),
    duplicateLayers: () => layerAction("duplicate"),
    renameLayer: () => { if (doc) renameLayer(doc.layers[layer].id); },
    merge: () => runLayerCommand("merge"), frame: newFrame,
    actual: () => view.current?.scale(1), fit: () => view.current?.fit(),
    grid: () => { if (editor) patchEditor({ grid: !editor.grid }); },
    tileGrid: toggleTileGrid, wrap: toggleWrap, swap: swapColors, help: () => showModal({ kind: "keys" }),
    commandPalette: () => openPalette("commands"),
    quickNavigate: () => openPalette("navigate"),
    focus: () => setFocus((value) => !value), cancel: cancelInteraction,
    cancelPointer: () => !!pointerAction && !!view.current?.cancel(),
    enter: () => { if (floatRef.current) dropFloat(); else if (!view.current?.confirm?.()) togglePlayback(); },
    previousFrame: () => frameStep(-1), nextFrame: () => frameStep(1),
    smallerBrush: () => stepBrush(-1), largerBrush: () => stepBrush(1),
    projectHub: () => setHubOpen((open) => !open),
    macroLibrary: () => openMacro(),
    valueCheck: () => { if (active) updateWorkspace((state) => setTabView(state, tabId, { valueCheck: !active.valueCheck })); },
    split: () => { if (active) changeSplit({ ...active.splitView, enabled: !active.splitView.enabled }); },
    captureBrush: captureStamp,
    motionPath: toggleMotionPath,
    clipping: () => runLayerCommand("clip"),
    tileRotate: () => turnStamp({ rot90: true }), tileFlipH: () => turnStamp({ flipH: true }), tileFlipV: () => turnStamp({ flipV: true }),
  };
  const keyActions = useRef(keys);
  keyActions.current = keys;
  useEffect(() => installShortcuts(() => keyActions.current, window, () => bindingsRef.current), []);
  useEffect(() => {
    // Chromium can send a native undo from a menu or search box to the last edited field.
    // Cancel before that field is changed and refocused, keeping local text undo/redo intact.
    function guardFieldHistory(event: InputEvent) {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      const field = event.target;
      if ((field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)
        && field !== document.activeElement) event.preventDefault();
    }
    document.addEventListener("beforeinput", guardFieldHistory, true);
    return () => document.removeEventListener("beforeinput", guardFieldHistory, true);
  }, []);

  const noDoc = !doc;
  const selectedLayer = doc?.layers[layer];
  // Whole-canvas transforms include all raster and material cels, but cannot reframe tile maps.
  const hasMap = useMemo(() => doc?.layers.some(item => item.kind === "tilemap"), [doc?.layers]);
  const canvasLocked = noDoc || hasMap;
  // Filters write raster cels, never a PBR channel. A dialog may operate on other frames
  // even when the current one is empty, while immediate commands need an existing cel.
  const rasterUnavailable = !target?.layerId;
  const celUnavailable = rasterUnavailable || !target.celId;
  const wrapAxes = (doc?.tileConfig.wrapX ? "X" : "") + (doc?.tileConfig.wrapY ? "Y" : "");
  const wrapLabel = label(wrapAxes + " 越界回绕", "Wrap " + wrapAxes);
  const wrapHidden = editor?.tile.wrapOpacity === 0;
  const wrapStatus = wrapAxes ? {
    text: wrapLabel + (wrapHidden ? label(" · 副本隐藏", " · Copies hidden") : ""),
    detail: label(`沿 ${wrapAxes} 轴越界的笔迹和移动像素会从另一侧出现。副本透明度只影响显示。`,
      `Strokes and moved pixels wrap across the ${wrapAxes} edges. Copy opacity only affects visibility.`),
  } : undefined;
  // The View menu, canvas shortcuts and command search share availability and state.
  const canvasCommands = {
    grid: { commandId: "grid", text: label("像素网格", "Pixel grid"), icon: Grid3X3, action: keys.grid,
      keys: shortcut("grid"), checked: editor?.grid ?? false, disabled: noDoc },
    tileGrid: { commandId: "tileGrid", text: label("瓦片网格", "Tile grid"), icon: Grid2X2, action: toggleTileGrid,
      keys: shortcut("tileGrid"), checked: doc?.tileConfig.showGrid ?? false, disabled: noDoc },
    wrap: { commandId: "wrap", icon: Repeat2, text: label("3×3 平铺", "3×3 tile wrap"), action: toggleWrap,
      keys: shortcut("wrap"), checked: wrapAxes === "XY", disabled: noDoc, detail: wrapStatus?.text,
      keywords: "越界回绕 无缝平铺 Wrap edges Seamless tiling" },
    artCheck: { commandId: "artCheck", text: label("作品检查与用色分析…", "Artwork inspection and color usage…"),
      icon: Scan, action: () => showModal({ kind: "artCheck" }), disabled: noDoc },
    valueCheck: { commandId: "valueCheck", text: t("view.valueCheck"), icon: Contrast, action: keys.valueCheck,
      keys: shortcut("valueCheck"), checked: active?.valueCheck, disabled: noDoc },
    split: { commandId: "split", text: t("view.split"), icon: Columns2, action: keys.split,
      keys: shortcut("split"), checked: active?.splitView.enabled, disabled: noDoc },
    light: { commandId: "previewLighting", text: label("2D 光照预览", "2D lighting preview"), icon: Sun,
      action: toggleLight, checked: Boolean(editor?.pbr?.previewLighting), disabled: noDoc },
    showGuides: { commandId: "guides.visible", text: label("显示参考线", "Show ruler guides"), icon: Ruler,
      action: () => { if (editor) patchEditor({ guides: { ...editor.guides, visible: !editor.guides.visible } }); },
      checked: editor?.guides.visible ?? false, disabled: noDoc },
    frameDiff: { commandId: "frameDiff", text: label("帧差异高亮检查", "Frame diff highlight"), icon: GitCompareArrows,
      action: () => { if (editor) patchEditor({ frameDiff: !editor.frameDiff }); },
      checked: editor?.frameDiff ?? false, disabled: noDoc || (doc?.frames.length ?? 0) < 2 },
    reference: { commandId: "referenceBoard", text: label("悬浮参考图板", "Floating reference board"), icon: PictureInPicture2,
      action: () => setRefBoardOpen((open) => !open), checked: refBoardOpen && !noDoc, disabled: noDoc },
    agentComparison: { commandId: "compareAgent", text: label("Agent 作画前后对比…", "Compare Agent edits…"), icon: Sparkles,
      action: () => showModal({ kind: "compare", agent: true }), disabled: !lastAgentEdit },
  } satisfies Record<string, NonNullable<MenuItem>>;
  const exportItem: MenuItem = {
    text: label("导出与引擎预设", "Export and engine profiles"), commandId: "export", icon: Download,
    action: keys.export, keys: shortcut("export"), disabled: noDoc,
  };
  const comparisonMenu: MenuItem[] = [
    { text: label("画面对比…", "Compare artwork…"), icon: Columns2, keywords: "卷帘视觉对比 快照 wipe visual diff comparison",
      action: () => showModal({ kind: "compare" }), disabled: noDoc },
    canvasCommands.agentComparison,
    { text: label("保存当前帧为对比基准", "Capture frame as visual diff baseline"), icon: Save, action: () => {
      if (!active || !doc) return;
      const manualBaseline = { width: doc.width, height: doc.height, frameIndex: frame, pixels: rendered.diffuse.slice() };
      updateWorkspace(state => setTabView(state, active.id, { manualBaseline }));
      tell(label(`已固定第 ${frame + 1} 帧为对比基准`, `Frame ${frame + 1} pinned for comparison`));
    }, disabled: noDoc },
  ];
  const assetMenu: MenuItem[] = [
    { text: label("打开或导入…", "Open or import…"), icon: FolderOpen, action: keys.open, keys: shortcut("open"), disabled: !runtime,
      keywords: [t("document.open"), t("import.aseprite"), t("import.gif"), "打开工程 导入 GIF 动画 PNG Aseprite PXP"].join(" ") },
    { text: label("导入精灵表…", "Import sprite sheet…"), icon: Scissors, commandId: "importSheet",
      keywords: "精灵表可视化切片导入 固定网格 grid sprite sheet slicer", action: () => showModal({ kind: "sheet", mode: "grid" }) },
    { text: label("概念图智能像素化…", "Pixelate concept image…"), icon: Sparkles, action: () => showModal({ kind: "pixelate" }) },
  ];
  const menus: [string, MenuItem[]][] = [
    [label("文件", "File"), [
      { text: t("document.new"), icon: FilePlus2, action: keys.new, keys: shortcut("new") },
      { text: t("document.recent"), icon: Clock, action: () => showWelcome(welcomeButton.current ?? { x: 6, y: 46 }) },
      { text: label("新建 Auto-Tile 模板", "New autotile template"), icon: Grid2X2, action: () => op("template") },
      ...assetMenu, null,
      { text: t("common.save"), icon: Save, action: keys.save, keys: shortcut("save"), disabled: noDoc || !runtime },
      { text: label("批量保存…", "Save multiple projects…"), icon: Layers, action: keys.saveAll, keys: shortcut("saveAll"), disabled: noDoc || !runtime },
      { text: label("工程还原点…", "Restore points…"), icon: Bookmark, action: keys.restorePoints, keys: shortcut("restorePoints"), disabled: !runtime },
      { text: label("另存为", "Save as"), icon: Save, action: keys.saveAs, keys: shortcut("saveAs"), disabled: noDoc || !runtime },
      exportItem,
      { text: label("导出位图字体…", "Export bitmap font…"), icon: Type, action: () => showModal({ kind: "bmfont" }), disabled: noDoc },
      { text: label("重新打开关闭的工程", "Reopen closed project"), icon: RotateCcw, action: keys.reopen, keys: shortcut("reopen"), disabled: !closedTabs.length },
      { text: label("上一个工程", "Previous project"), action: keys.previousTab, keys: shortcut("previousTab"), disabled: state.tabs.length < 2 },
      { text: label("下一个工程", "Next project"), action: keys.nextTab, keys: shortcut("nextTab"), disabled: state.tabs.length < 2 },
      { text: label("关闭标签", "Close tab"), icon: X, action: keys.close, keys: shortcut("close"), disabled: noDoc },
    ]],
    [label("编辑", "Edit"), [
      { text: t("edit.undo"), icon: Undo2, action: keys.undo, keys: shortcut("undo"), disabled: !canUndo },
      { text: t("edit.redo"), icon: Redo2, action: keys.redo, keys: shortcut("redo"), disabled: !canRedo },
      { text: t("history.title"), commandId: "history", keywords: "视觉快照 历史记录 Visual snapshots History", icon: History,
        action: toggleHistory, disabled: noDoc }, null,
      { text: label("剪切", "Cut"), icon: Scissors, action: keys.cut, keys: shortcut("cut"), disabled: !target || target.alphaLock },
      { text: label("复制", "Copy"), icon: Copy, action: keys.copy, keys: shortcut("copy"), disabled: !target },
      { text: label("粘贴", "Paste"), icon: Clipboard, action: keys.paste, keys: shortcut("paste"), disabled: !target || target.alphaLock },
      { text: label("多帧素材库…", "Sprite library…"), icon: Grid2X2, action: keys.spriteLibrary, keys: shortcut("spriteLibrary") },
      { text: label("清除", "Clear"), icon: Trash2, action: keys.clear, keys: shortcut("clear"), disabled: !target || target.alphaLock }, null,
      { text: label("全选", "Select all"), icon: Scan, action: keys.selectAll, keys: shortcut("selectAll"), disabled: noDoc },
      { text: label("取消选区", "Deselect"), icon: X, action: keys.deselect, keys: shortcut("deselect"), disabled: !selection && !floating },
      { text: label("反选", "Invert selection"), icon: Contrast, action: keys.invert, keys: shortcut("invert"), disabled: noDoc },
      { text: transformTitle, icon: Move, action: keys.transform, keys: shortcut("transform"), disabled: !!transformBlocked },
      { text: label("像素错切变形…", "Pixel shear / skew…"), icon: SlidersHorizontal, action: () => op("shear"), disabled: rasterUnavailable },
      ...([["expand", label("扩展选区…", "Expand selection…")], ["contract", label("收缩选区…", "Contract selection…")],
        ["border", label("边界选区…", "Selection border…")], ["stroke", label("选区描边…", "Stroke selection…")]] as const)
        .map(([operation, text]) => ({ text, icon: Scan, action: () => showModal({ kind: "modifySelection", operation }),
          disabled: !selection || operation === "stroke" && (!target || target.alphaLock) })),
      { text: label("捕获印章笔刷", "Capture stamp"), icon: Stamp, action: captureStamp, keys: shortcut("captureBrush"), disabled: !selection && !floating },
      { text: label("工程印章笔刷…", "Project stamps…"), icon: Brush, action: () => showModal({ kind: "brushes" }), disabled: noDoc },
      { text: label("跨帧批量变换…", "Batch cel transform…"), icon: Layers, action: () => showModal({ kind: "batch" }), disabled: rasterUnavailable },
    ]],
    [label("画布", "Canvas"), [
      { text: label("调整画布尺寸", "Resize canvas"), icon: Maximize2, action: () => showModal({ kind: "resize" }), disabled: canvasLocked },
      { text: label("整图缩放", "Scale image"), icon: Image, action: () => op("scale"), disabled: canvasLocked },
      { text: label("按选区裁切", "Crop to selection"), icon: Crop, action: cropSelection, disabled: canvasLocked || !selection?.bounds.w },
      { text: label("自动裁切透明边缘", "Trim transparent edges"), icon: Scissors, action: () => op("trim"), disabled: canvasLocked },
      { text: label("循环偏移", "Wrap offset"), icon: Repeat2, action: () => op("offset"), disabled: rasterUnavailable },
      { text: label("2:1 等距立方体 / 菱形模板…", "2:1 Isometric cube / diamond…"), icon: Grid2X2, action: () => op("isoCube"), disabled: rasterUnavailable || target.alphaLock }, null,
      { text: label("旋转 90° 顺时针", "Rotate 90° clockwise"), icon: RotateCw, action: () => flipOrRotate(90), disabled: canvasLocked },
      { text: label("旋转 90° 逆时针", "Rotate 90° counterclockwise"), icon: RotateCcw, action: () => flipOrRotate(-90), disabled: canvasLocked },
      { text: label("旋转 180°", "Rotate 180°"), icon: RotateCw, action: () => flipOrRotate(180), disabled: canvasLocked },
      { text: label("水平翻转", "Flip horizontally"), icon: FlipHorizontal2, action: () => flipOrRotate("x"), disabled: canvasLocked },
      { text: label("垂直翻转", "Flip vertically"), icon: FlipVertical2, action: () => flipOrRotate("y"), disabled: canvasLocked },
    ]],
    [label("图层", "Layer"), [
      { text: label("新建图层", "New layer"), icon: Plus, action: keys.layer, keys: shortcut("layer"), disabled: noDoc },
      { text: label("新建图层组", "New group"), icon: Folder, action: () => appendLayer(true), disabled: noDoc },
      { text: label("重命名图层", "Rename layer"), icon: Tag, action: keys.renameLayer, keys: shortcut("renameLayer"), disabled: noDoc },
      { text: label("编组", "Group layers"), icon: Folder, action: keys.groupLayers, keys: shortcut("groupLayers"), disabled: !layerCommands.group },
      { text: label("解组", "Ungroup layers"), icon: FolderOpen, action: keys.ungroupLayers, keys: shortcut("ungroupLayers"), disabled: !layerCommands.ungroup },
      { text: label("复制图层", "Duplicate layer"), icon: Copy, action: keys.duplicateLayers, keys: shortcut("duplicateLayers"), disabled: !layerCommands.duplicate },
      { text: label("删除图层", "Delete layer"), icon: Trash2, action: () => layerAction("delete"),
        disabled: !layerCommands.remove }, null,
      { text: label("剪贴蒙版", "Clipping mask"), icon: CornerDownRight, action: keys.clipping, keys: shortcut("clipping"),
        checked: Boolean(selectedLayer?.clippingMask), disabled: !layerCommands.clip },
      { text: label("实时图层特效…", "Live layer effects…"), icon: Sparkles, action: () => { if (selectedLayer) showModal({ kind: "liveFx", layerId: selectedLayer.id }); },
        disabled: !selectedLayer || selectedLayer.kind === "reference" },
      { text: label("向下合并", "Merge down"), icon: Merge, action: keys.merge, keys: shortcut("merge"), disabled: !layerCommands.merge },
      { text: label("合并可见图层", "Merge visible"), icon: Layers, action: () => runLayerCommand("visible"), disabled: !layerCommands.visible },
      { text: label("拼合图像", "Flatten image"), icon: Layers, action: () => runLayerCommand("flatten"), disabled: !layerCommands.flatten },
    ]],
    [label("滤镜", "Filters"), [
      { text: label("自动描边…", "Outline…"), icon: Sparkles, action: () => op("outline"), disabled: rasterUnavailable },
      { text: label("像素投影…", "Drop shadow…"), icon: Layers, action: () => op("dropShadow"), disabled: rasterUnavailable },
      { text: label("颜色量化到调色板…", "Quantize to palette…"), icon: Palette, action: () => op("quantize"), disabled: rasterUnavailable },
      { text: label("HSV 色彩调整…", "Adjust HSV…"), icon: SlidersHorizontal, action: () => op("hsv"), disabled: rasterUnavailable },
      { text: label("亮度与对比度…", "Brightness and contrast…"), icon: Contrast, action: () => op("contrast"), disabled: rasterUnavailable },
      { text: label("颜色替换…", "Replace color…"), icon: Palette, action: () => op("replace"), disabled: rasterUnavailable }, null,
      { text: label("灰度化 · 写入像素", "Convert pixels to grayscale"), keywords: "Convert to grayscale", icon: Contrast, action: () => runFilter("gray"), disabled: celUnavailable },
      { text: label("反相", "Invert colors"), icon: Blend, action: () => runFilter("invert"), disabled: celUnavailable },
      { text: label("标记八邻孤点", "Select 8-way isolated pixels"), keywords: "标记孤立像素 Select isolated pixels",
        icon: WandSparkles, action: () => inspectIsolated(false), disabled: !target?.layerId },
      { text: label("移除八邻孤点…", "Remove 8-way isolated pixels…"), keywords: "移除孤立像素 Remove isolated pixels",
        icon: Sparkles, action: () => inspectIsolated(true), disabled: !target?.layerId || target.alphaLock },
      { text: label("动作扩展库…", "Action library…"), icon: Play, keys: shortcut("macroLibrary"), action: keys.macroLibrary, disabled: !runtime },
      { text: label("批量整理素材…", "Batch process assets…"), keywords: "批量 AI 资产风格统一管线 unify-assets style pipeline", icon: FolderOpen, action: () => showModal({ kind: "stylePipeline" }) },
    ]],
    [label("动画", "Animation"), [
      { text: label("对齐帧…", "Align frames…"), icon: ArrowDownToLine, keywords: "批量脚底贴地对齐 底边 锚点 ground pivot",
        action: () => showModal({ kind: "alignFrames", tabId, selected: frameRange }), disabled: !doc || doc.frames.length < 2 },
      { text: label("残影、拉丝与二次运动…", "Afterimages, smears and secondary motion…"), icon: Activity, action: () => showModal({ kind: "motion" }), disabled: noDoc },
      { text: label("支撑脚滑移检查…", "Foot slide check…"), icon: Footprints, keywords: "滑步 接地 脚底 foot contact ground drift",
        action: () => showModal({ kind: "footCheck" }), disabled: !doc || doc.frames.length < 2 },
      { text: label("运动轨迹", "Motion path"), icon: Activity, action: keys.motionPath, keys: shortcut("motionPath"), checked: Boolean(motionTarget), disabled: noDoc },
      { text: label("显示音频轨", "Show audio track"), icon: Music, action: showAudioTrack, disabled: noDoc },
    ]],
    [label("视图", "View"), [
      { text: label("快速定位…", "Quick navigation…"), icon: Search, action: keys.quickNavigate, keys: shortcut("quickNavigate") },
      { text: label("工作区布局", "Workspace layout"), icon: Columns2,
        children: layoutMenu(layoutControls, (inspector) => { setFocus(false); setSidebarOpen(true); if (doc) patchEditor({ inspector }); }) },
      { text: label("显示时间轴", "Show timeline"), icon: Film, checked: !focus && !timelineCollapsed, disabled: noDoc,
        action: () => { setFocus(false); setTimelineCollapsed(!focus && !timelineCollapsed); } }, null,
      { text: label("适应窗口", "Fit view"), icon: Focus, action: keys.fit, keys: shortcut("fit"), disabled: noDoc },
      { text: label("实际像素 100%", "Actual pixels 100%"), icon: Maximize2, action: keys.actual, keys: shortcut("actual"), disabled: noDoc },
      canvasCommands.grid, canvasCommands.tileGrid, canvasCommands.wrap,
      canvasCommands.artCheck, canvasCommands.valueCheck,
      { text: label("画面对比与基准", "Compare and set baseline"), icon: Columns2, children: comparisonMenu, disabled: noDoc },
      canvasCommands.split, canvasCommands.light,
      { text: label("深色画布底纹", "Dark canvas background"), icon: Moon, action: toggleCanvasChecker,
        checked: canvasChecker === "dark", disabled: noDoc },
      { text: label(resolvedTheme === "dark" ? "切换浅色主题" : "切换深色主题", resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"),
        icon: resolvedTheme === "dark" ? Sun : Moon, action: () => toggleAppearance() },
      { text: label("显示游戏标注", "Show game annotations"), icon: Eye, action: () => patchEditor({ annotationsVisible: !editor.annotationsVisible }),
        checked: editor?.annotationsVisible ?? false, disabled: noDoc },
      canvasCommands.showGuides, canvasCommands.frameDiff, canvasCommands.reference,
      { text: label("专注模式", "Focus mode"), icon: Focus, action: keys.focus, keys: shortcut("focus"), checked: focus },
      { text: t("workspace.title"), icon: PanelLeftOpen, action: keys.projectHub, keys: shortcut("projectHub"), checked: hubOpen },
    ]],
    [label("引擎", "Engine"), [
      exportItem,
      { text: syncProfilesLabel(), keywords: "立即同步全部预设 同步预设 Sync all profiles now", icon: RefreshCw, action: requestSync, keys: shortcut("sync"), disabled: !hasProfiles || currentSync?.running },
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
      commandId: "symmetry." + mode, text, checked: editor.symmetry.mode === mode, action: () => patchEditor({ symmetry: { ...editor.symmetry, mode } }),
    })), null,
    ...([4, 6, 8, 12] as const).map((segments) => ({
      commandId: "symmetry.radial." + segments, text: label("径向 ", "Radial ") + segments,
      checked: editor.symmetry.mode === "radial" && radialSegments(editor.symmetry) === segments,
      action: () => patchEditor({ symmetry: { ...editor.symmetry, mode: "radial", segments } }),
    })),
    { commandId: "symmetry.kaleidoscope", text: label("万花筒镜像", "Kaleidoscope mirror"), checked: Boolean(editor.symmetry.kaleidoscope),
      action: () => patchEditor({ symmetry: { ...editor.symmetry, kaleidoscope: !editor.symmetry.kaleidoscope } }),
      disabled: editor.symmetry.mode !== "radial" },
    { commandId: "symmetry.center", text: label("居中参考线", "Center guides"), action: () => patchEditor({ symmetry: centeredSymmetry(editor.symmetry) }),
      disabled: editor.symmetry.mode === "none" },
  ] : [];

  const guidesMenu: MenuItem[] = editor && doc ? [
    canvasCommands.showGuides,
    { commandId: "guides.snap", text: label("移动时吸附到参考线", "Snap to guides"), checked: editor.guides.snap,
      action: () => patchEditor({ guides: { ...editor.guides, snap: !editor.guides.snap } }) },
    { commandId: "guides.lock", text: label("锁定参考线", "Lock guides"), checked: editor.guides.locked,
      action: () => patchEditor({ guides: { ...editor.guides, locked: !editor.guides.locked } }) },
    null,
    { commandId: "guides.vertical", text: label("添加垂直中线", "Add vertical center guide"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, { id: `guide_x_${Date.now()}`, axis: "x", pos: Math.round(doc.width / 2) }] } }) },
    { commandId: "guides.horizontal", text: label("添加水平中线", "Add horizontal center guide"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, { id: `guide_y_${Date.now()}`, axis: "y", pos: Math.round(doc.height / 2) }] } }) },
    { commandId: "guides.crosshair", text: label("添加十字中线", "Add center crosshair guides"),
      action: () => patchEditor({ guides: { ...editor.guides, visible: true, items: [...editor.guides.items, ...createCenterGuides(doc.width, doc.height)] } }) },
    null,
    { commandId: "guides.clear", text: label("清除全部参考线", "Clear all guides"), disabled: editor.guides.items.length === 0,
      action: () => patchEditor({ guides: { ...editor.guides, items: [] } }) },
  ] : [];

  const canvasShortcuts = useRef<HTMLDivElement>(null);
  const canvasOptions: (NonNullable<MenuItem> & { icon: typeof Scan; quick?: boolean })[] = [
    { ...canvasCommands.agentComparison, quick: !!lastAgentEdit },
    { ...canvasCommands.artCheck, quick: true, checked: modal?.kind === "artCheck" },
    { icon: FlipHorizontal2, quick: true, text: label("多轴对称", "Symmetry"), disabled: noDoc,
      checked: Boolean(editor && editor.symmetry.mode !== "none"), children: symmetryMenu },
    { icon: Ruler, text: label("标尺参考线", "Ruler guides"), disabled: noDoc,
      checked: Boolean(editor?.guides.visible && editor.guides.items.length > 0), children: guidesMenu },
    { ...canvasCommands.grid, quick: true }, canvasCommands.tileGrid, canvasCommands.wrap,
    { ...canvasCommands.frameDiff, text: label("帧差异高亮检查（对比上一帧）", "Frame diff highlight (vs previous frame)") },
    { ...canvasCommands.reference, quick: true }, canvasCommands.valueCheck,
    { ...canvasCommands.split, quick: true }, canvasCommands.light,
  ];
  // Retain compact button labels when a shortcut moves into the overflow menu.
  const viewOptions = canvasOptions.map(({ text, keys, ...option }) => {
    const title = text.replace(/…$/, "");
    return option.quick && keys ? { ...option, text: title + " · " + keys } : { ...option, text: title, keys };
  });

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

  const syncError = issues.filter(issue => issue.source === "sync" && issue.tabId === tabId)
    .map(issue => [issue.profileName, issue.text || label("同步失败", "Sync failed")].join(" · ")).join(" / ");
  const syncMode = !hasProfiles ? "empty" : currentSync?.running ? "running" : syncError ? "error" : synced ? "synced" : "pending";
  const syncTitle = !hasProfiles ? label("无引擎预设", "No engine profiles")
    : currentSync?.running ? label("正在同步引擎", "Syncing engine profiles") : syncError
      || shortcutTitle(synced ? label("已同步", "Synced") : label("未同步更改", "Changes pending"), "sync");
  const canvasActions = useMemo<ViewActions>(() => ({
    fit: () => view.current?.fit(), scale: (ratio) => view.current?.scale(ratio),
    step: (direction) => view.current?.step(direction), focus: () => view.current?.focus(),
    settle: (scope) => view.current?.settle(scope), cancel: (reason) => view.current?.cancel(reason) ?? false,
  }), []);

  async function runExport(profile: ExportProfile, options: OneOffExport, approved: bridge.PlannedOutput[]) {
    if (!active || !doc) throw new Error(label("工程已关闭。", "Project is closed."));
    const result = await enqueueFile(active.id, () => {
      const item = tab(active.id);
      if (!item || item.revision !== active.revision || item.path !== active.path) {
        throw new Error(label("工程已变化，请重新预览。", "Project changed. Preview the output again."));
      }
      return bridge.publishExportProfile(doc, active.path, profile, options, approved);
    });
    if (!result.success) throw new Error(result.error ?? label("导出失败。", "Export failed."));
    const message = syncDescription([result]);
    tell(label("已导出 · ", "Exported · ") + message, false, { tabId: active.id });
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

  const paletteItems: UiCommandPaletteItem[] = useMemo(() => {
    if (!paletteOpen) return [];
    const items: UiCommandPaletteItem[] = [];
    if (paletteOpen === "commands") {
      const names = shortcutSearchNames(bindings);
      const sources: [string, MenuItem[]][] = [...menus, [label("画布选项", "Canvas options"), canvasOptions]];
      const commands: UiCommandPaletteItem[] = menuCommandLeaves(sources).map(({ entry, parent, keywords, ...leaf }) => ({
        ...leaf, kind: "command", title: entry.text, icon: entry.icon ?? parent?.icon, categoryLabel: parent?.text,
        shortcut: entry.keys, checked: entry.checked, detail: entry.detail,
        aliases: menuAliases(entry.text, entry.keys, names),
        keywords: [keywords, entry.action === keys.macroLibrary && "动作宏 宏编辑器 action macros",
          entry.commandId === "export" && "文件 引擎 File Engine"].filter(Boolean).join(" "),
      }));
      commands.push({ kind: "command", id: "action:captureSprite", icon: Stamp,
        title: label("收藏为素材…", "Capture sprite…"), category: label("编辑", "Edit"),
        aliases: ["收藏为素材", "Capture sprite"], shortcut: shortcut("captureSprite"), disabled: noDoc, run: keys.captureSprite });
      commands.push({ kind: "command", id: "action:smartSlice", icon: Wand2,
        title: label("导入精灵表", "Import sprite sheet") + " · " + t("import.smartSheet"),
        category: label("文件", "File"), aliases: ["智能切片", "智能识别", "Smart slice", "Smart detect"],
        keywords: "导入精灵表 智能模式 Import sprite sheet smart mode",
        run: () => showModal({ kind: "sheet", mode: "smart" }) });
      commands.push({ kind: "command", id: "action:home", icon: FolderOpen,
        title: label("主页", "Home"), category: label("文件", "File"),
        aliases: ["首页", "开始创作", "Start creating"], keywords: "Recent projects 最近项目", run: showHome });
      for (const kind of ["harbor", "fox", "potion"] as const) {
        const [zh, en] = sampleNames[kind];
        commands.push({ kind: "command", id: "sample:" + kind, icon: FileImage,
          title: label(zh, en), category: label("示例工程", "Sample projects"),
          keywords: "示例工程 sample projects " + zh + " " + en, run: () => { void openSample(kind).catch(fail); } });
      }
      items.push(...uniqueMenuCommands(commands));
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
        items.push({
          kind: "tool", id: `tool:${toolId}`,
          category: toolCategory,
          title: toolName(toolId),
          icon: toolIcons[toolId],
          detail: toolId === "stamp" && !stamp ? label("捕获选区或从笔刷槽载入", "Capture a selection or load a stamp") : undefined,
          shortcut: toolShortcut(`tool.${toolId}`) || undefined,
          keywords: toolSearchKeywords(toolId),
          checked: tool === toolId,
          disabled: noDoc,
          run: () => pickTool(toolId),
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
    const folders = runtime ? projectFolders([
      ...settings.recentFiles.map(file => file.path), ...state.tabs.flatMap(item => item.path ? [item.path] : []),
    ]) : openFolders;
    for (const item of state.tabs) {
      if (item.path) openPaths.add(pathKey(item.path));
      const id = "tab:" + item.id;
      items.push({
        kind: "project", id, category: t("palette.category.tabs"),
        title: tabTitle(item), icon: FileImage, keywords: item.path ?? undefined,
        badges: projectBadges?.get(id), folder: item.path ? folders.get(item.path) : undefined,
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
        title: basename(path), detail: path, folder: folders.get(path), keywords: path, icon: Clock, run: () => { void openFromHistory({ path }); } });
    }
    return items;
  }, [paletteOpen, menus, canvasOptions, projectBadges, openFolders, noDoc, stamp, tool, rememberedTools, bindings, state.tabs, tabId, groups, settings.locale, settings.recentFiles,
    doc, editor?.timelineTag, variant, frameCache, thumbnailSource]);

  const statusFile = fileStatus(active, !!dirty, !!draftSaved, saving.has(tabId));
  const fileDetail = statusFile === "review" ? label("磁盘版本有变化，点击核对版本", "File changed on disk. Review versions")
    : savedStrokes ? shortcutTitle(label("Agent 草稿已存至本地，另存进度副本", "Agent draft saved locally. Save a copy"), "save")
    : draftSaved ? shortcutTitle(label("已保留本地恢复副本，保存工程", "Local recovery copy retained. Save project"), "save")
    : statusFile === "dirty" ? label("有未保存的更改", "Unsaved changes")
    : statusFile === "draft" ? label("草稿尚未写入工程文件", "Draft has not been saved to a project file") : active?.path ?? undefined;
  const diffStatus = frameDiffData ? {
    text: label("帧差 ", "Diff ") + frameDiffData.changedCount + " px",
    detail: frame === 0 ? label(`循环上一帧 · 第 ${doc?.frames.length} 帧。青色表示新增或修改，红色表示移除。`,
      `Previous frame (loop) · Frame ${doc?.frames.length}. Cyan marks added or changed pixels and red marks removals.`)
      : label("与上一帧相比，青色表示新增或修改，红色表示移除。", "Compared to the previous frame, cyan marks added or changed pixels and red marks removals."),
  } : diffMode === "off" ? undefined : {
    text: label("帧差暂停", "Diff paused"),
    detail: diffMode === "lighting" ? label("光照预览时暂停帧差高亮。", "Frame diff is paused during lighting preview.")
      : diffMode === "material" ? label("编辑材质时暂停帧差高亮。", "Frame diff is paused while editing a material.")
        : label("播放时暂停帧差高亮。", "Frame diff is paused during playback."),
  };
  // The editor container can shrink independently of the window or scroll the active tab out of view.
  const [agentCountHidden, setAgentCountHidden] = useState(false);
  useLayoutEffect(() => {
    if (drawing?.kind !== "stream") return;
    const count = strip.current?.querySelector('[aria-selected="true"] [data-stream-count] b');
    if (!count) { setAgentCountHidden(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      setAgentCountHidden(!entry.isIntersecting || entry.intersectionRatio < 0.98);
    }, { root: strip.current, threshold: 0.98 });
    observer.observe(count);
    return () => observer.disconnect();
  }, [tabId, drawing?.kind]);
  function statusAction(): StatusAction {
    if (pointerAction) {
      const cancel = (text: string) => [shortcut("cancel"), text].filter(Boolean).join(" ");
      if (pointerAction === "pan") return { title: toolName("hand"), hints: [cancel(label("结束平移", "End pan"))] };
      if (pointerAction === "size") return { title: label("笔刷大小", "Brush size"),
        hints: [cancel(label("取消调整", "Cancel resize")), label("松开确认", "Release to apply")] };
      // Compact layouts hide the second hint, so keep the sample target in the title.
      const release = pointerAction === "bg" ? label("松开取背景色", "Release for background")
        : label("松开取前景色", "Release for foreground");
      const cancelSample = cancel(label("取消取色", "Cancel sampling"));
      return { title: release, hints: [cancelSample], detail: [toolName("picker"), cancelSample, release].join(" · ") };
    }
    const cancel = drawing || floating || (selection && !selection.bounds.w) ? shortcut("cancel") : "";
    const cancelHint = [cancel, t("common.cancel")].filter(Boolean).join(" ");
    if (drawing) {
      const progress = drawing.kind !== "stream" ? drawing.info.label
        : savedStrokes ? label(`${savedStrokes} 笔`, savedStrokes === 1 ? "1 stroke" : `${savedStrokes} strokes`)
          : label("等待落笔", "Waiting for strokes");
      const stop = drawing.kind === "stream" ? [cancel, label("丢弃", "Discard")].filter(Boolean).join(" ") : cancelHint;
      return { title: "Agent", kind: "agent", hints: savedStrokes && !agentCountHidden ? [stop] : [progress, stop],
        detail: [drawing.info.label, drawing.kind === "stream" && progress, label("可切换标签继续作画", "Drawing continues across tabs"), stop].filter(Boolean).join(" · ") };
    }
    if (floating) {
      const commit = [shortcut("enter"), label("落位", "Commit")].filter(Boolean).join(" ");
      const primary = commit + " · " + cancelHint;
      if (floatState?.hint) return { title: floatState.hint, kind: "transform", blocked: true, hints: [primary] };
      return { title: label("变换", "Transform"), kind: "transform", hints: [primary, label("Shift 等比缩放", "Shift scale")],
        detail: primary + label(" · Shift 锁轴或等比缩放 · Ctrl 拖边斜切 · Alt 暂停吸附", " · Shift constrains · Ctrl + edge skews · Alt suspends snapping") };
    }
    const message = visibleNotice(notice, state.activeTabId, editingOutline || (!!selection && !selection.bounds.w));
    if (message) return { title: message, kind: "notice" };
    if (editingOutline) return { title: label("仅移选框", "Move outline"), kind: "selection", hints: [label("方向键微调", "Arrows nudge"), label("Shift + 方向键移动 8 px", "Shift + arrows move 8 px")] };
    if (selection && !selection.bounds.w) return { title: label("空选区", "Empty selection"), kind: "selection", hints: [cancelHint] };
    if (paintChannel !== "diffuse" && tool !== "metadata") {
      const name = paintChannel === "normal" ? label("法线", "Normal")
        : paintChannel === "emission" ? label("自发光", "Emission") : label("高光", "Specular");
      return { title: toolName(tool), hints: [target ? label(`绘制${name}`, `Painting · ${name}`)
        : label(`${name} · 暂停绘制`, `${name} · Painting paused`)] };
    }
    if (tool === "move" && moveSelectedOnly) {
      const normal = shortcut("tool.move");
      return { title: label(`移动所选 ${picked.ids.length} 层`, `Move ${picked.ids.length} selected`),
        hints: [label("方向键微调", "Arrows nudge"), ...(normal ? [normal + label(" 恢复常规移动", " for normal move")] : [])] };
    }
    const { tiles, right } = context;
    if (tiles) {
      const { mode } = tiles;
      const sample = label("Alt 取瓦片", "Alt sample tile");
      const pick = label("右键取色", "Right pick color");
      if (tool === "picker") return { title: label("取瓦片", "Pick tile"), hints: [label("点击地图取样", "Click map to sample")] };
      if (mode === "pixel") {
        const pixel = tool === "eraser" ? label("擦除瓦片像素", "Erase tile pixels") : label("原地改像素", "Edit tile pixels");
        return { title: pixel, hints: [label("同一瓦片同步更新", "Edits all copies"),
          right === "picker" ? pick : right === "eraser" ? label("右键擦除", "Right erase") : label("右键背景色", "Right background"),
          label("Alt 取色", "Alt sample color")] };
      }
      const fill = tool === "fill" && mode === "stamp";
      const title = mode === "terrain" ? tool === "eraser" ? label("擦除地形", "Erase terrain") : label("地形刷", "Terrain")
        : tool === "eraser" ? label("擦除瓦片", "Erase tiles")
        : !tiles.stamp ? label("请选择当前层的瓦片", "Select a tile for this layer")
        : fill ? label("填充瓦片", "Fill tiles") : label("贴图刷", "Stamp tiles");
      return { title, hints: [right === "picker" ? pick : fill ? label("右键清空连片", "Right clear region") : label("右键擦除", "Right erase"), sample] };
    }
    return toolActivity(tool, shortcut, right, brush.shadeDirection, eraserBrush.width);
  }
  const home = <ProjectHome
    recentFiles={settings.recentFiles}
    runtime={runtime}
    shortcut={shortcut}
    onNew={() => keys.new()}
    onOpen={() => { dismissHome(); keys.open(); }}
    onOpenRecent={(path) => { dismissHome(); void openFromHistory({ path }); }}
    onRecentActions={showRecentActions}
    onSample={openSample}
    onError={(error) => { dismissHome(); fail(error); }}
    onTemplate={createTemplate}
  />;
  const shellClassName = "shell"
    + (windowFocused ? "" : " is-unfocused")
    + (windowFullscreen ? " is-fullscreen" : "")
    + (runtime && platform === "macos" ? " is-macos" : "");

  return <>
    <div className={shellClassName} style={layoutControls.style} inert={nativeDialog || finalizing} aria-busy={nativeDialog || finalizing} data-checker={settings.themeChecker}>
      <TitleBar
        runtime={runtime}
        platform={platform}
        focused={windowFocused}
        maximized={windowMaximized}
        fullscreen={windowFullscreen}
        focusMode={focus}
        menus={menus}
        expandedMenu={menu?.anchor?.dataset.titlebarMenu}
        welcomeRef={welcomeButton}
        onShowWelcome={noDoc ? showWelcome : showHome}
        onShowMenu={(...args) => { setPlaying(false); showMenu(...args); }}
        onHoverMenu={hoverMenu}
        onOpenCommandPalette={keys.commandPalette}
        onExitFocus={() => setFocus(false)}
        canUndo={canUndo}
        canRedo={canRedo}
        historyRef={historyButton}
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
        onToggleHistory={toggleHistory}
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
            <OverlayBoundary close={() => setHubOpen(false)} fallback={<div className="pp-hub-loading" role="status">{label("正在加载…", "Loading…")}</div>}>
              <LazyProjectHub open={hubOpen && hubVisible} rootDir={hub.root} assets={hub.assets} query={hub.query} activePath={active?.path}
                activity={hub.activity} message={hub.message} error={hub.error}
                onQueryChange={(query) => setHub((current) => ({ ...current, query }))}
                onOpenDirectory={() => void chooseProject().catch((error) => setHub((current) => ({ ...current, error: errorMessage(error) })))}
                onRefresh={() => { if (hub.root) void scanProject(hub.root); }}
                dirtyPaths={state.tabs.flatMap((item) => item.path && (isTabDirty(item) || item.diskConflict || agent.current(item.id) ||
                  item.id === state.activeTabId && (floating || draft || documentDraft)) ? [item.path] : [])}
                onUseCurrentFolder={() => { const root = parentDirectory(active?.path); if (root) void scanProject(root); }}
                onSync={syncProject}
                onOpenProject={(path) => { void openHubProject(path).catch(fail); }}
                lintTarget={active && { id: active.id, revision: active.revision, frame: active.activeFrame, synced }}
                onLintCurrent={doc && active ? async (rules, signal) => ({
                  ...await runDocumentLint(doc, rules, active.path ?? doc.name, synced, signal), tabId: active.id,
                }) : undefined}
                onLintWorkspace={runtime && hub.root ? (rules) => bridge.validateWorkspace(hub.root!, rules) : undefined}
                onJumpViolation={(path, issue, id) => { void openHubProject(path, issue, id).catch(fail); }}
                onClose={() => setHubOpen(false)} locale={settings.locale} />
            </OverlayBoundary>
          </div>
        </div>}
        <ToolRail tool={tool} fg={brushFg} bg={bg} hasStamp={Boolean(stamp)} modeFor={modeFor}
          activate={keys.selectTool} select={pickTool} menuCommand={menu?.items[0]?.commandId}
          swap={swapColors} disabled={noDoc} shortcut={toolShortcut} showMenu={showMenu}
          color={(secondary) => showModal({ kind: "color", target: secondary ? "bg" : "fg" })} />
        <main className={"editor" + (focus ? " editor-focus" : "") + (noDoc ? " editor-empty" : "")}>
          <div className="docbar" data-dragging-tab={tabGhost ? "true" : undefined}>
            <div className="doc-tabs" role="tablist" aria-label={label("工程标签", "Project tabs")} ref={strip} onWheel={scrollToolbar}
              data-sortable={state.tabs.length > 1 ? "true" : undefined} onClickCapture={guardTabClick}>
              {state.tabs.map((item, index) => {
                const selected = item.id === tabId;
                const title = displayTabName(item);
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
                  data-menu-target={menu?.tabTarget === item.id || undefined}
                  data-dragging={isDraggedSource ? "true" : undefined}
                  data-shift={shiftX ? (shiftX < 0 ? "left" : "right") : undefined}
                  onPointerDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const bounds = event.currentTarget.getBoundingClientRect();
                    setMenu({ x: event.clientX || bounds.left, y: bounds.bottom + 3, items: tabMenu(item), tabTarget: item.id });
                  }}
                  onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); requestClose(item.id); } }}>
                  <button type="button" className="doc-name" role="tab" aria-selected={selected} tabIndex={selected ? 0 : -1}
                    aria-description={item.path ?? undefined}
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
                    {projectIndicators(item, title)}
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
            {state.tabs.length > 1 && <IconButton icon={ChevronDown} className="tab-list-button" popup="menu" expanded={projectListOpen}
              title={label("所有打开的工程", "All open projects")} click={event => showMenu(event.currentTarget, projectList())} />}
            <IconButton icon={Plus} title={shortcutTitle(label("新建标签", "New tab"), "new")} className="tab-add" click={keys.new} />
            <div className="canvas-actions">
              {drawing && <DrawingActions actions={drawingActions(tabId, drawing)} />}
              {activeFilter
                ? <button className="pp-panel-btn doc-filter-cancel" type="button" onClick={() => activeFilter.abort()}
                    aria-label={label("取消滤镜", "Cancel filter")}
                    data-tip={label("正在处理滤镜，取消后会保留原图。", "Processing a filter. Cancel to keep the original pixels.")}>
                    <X size={13} aria-hidden /><span>{label("取消滤镜", "Cancel filter")}</span>
                  </button>
                : doc && !drawing && <span className="mono doc-dimensions">{doc.width}×{doc.height}</span>}
              <div className="canvas-action-list" ref={canvasShortcuts}>
                {viewOptions.filter(item => item.quick).map(({ text, icon, checked, disabled, children, action }) =>
                  <IconButton key={text} icon={icon} title={text} active={checked} disabled={disabled}
                    click={children ? event => showMenu(event.currentTarget, children) : () => action?.()} />)}
              </div>
              <IconButton className="canvas-more" icon={Ellipsis} active={!!wrapStatus || viewOptions.some(item => !item.quick && item.checked)} title={label("画布选项", "Canvas options")}
                click={event => {
                  // Follow the actual container query, including inspector and focus-mode resizes.
                  const visible = !!canvasShortcuts.current?.getClientRects().length;
                  showMenu(event.currentTarget, visible ? viewOptions.filter(item => !item.quick) : viewOptions);
                }} />
              {!focus && !noDoc && <IconButton icon={PanelRight} title={label("显示或隐藏检查器", "Toggle inspector")}
                active={sidebarOpen} click={() => setSidebarOpen(open => !open)} />}
              <IconButton icon={Focus} title={shortcutTitle(label("专注模式", "Focus mode"), "focus")} active={focus} click={keys.focus} />
            </div>
          </div>
          {active && doc && editor ? <>
            <div className="stage-shell" ref={canvasLayout.stage} data-split-dock={active.splitView.enabled ? canvasLayout.dock : undefined}>
              <div ref={canvasLayout.panes} className={"drawing-layout" + (active.splitView.enabled ? " has-split" : "")}
                style={{ "--split": (1 - canvasLayout.ratio) * 100 + "%" } as CSSProperties}>
              <PanelBoundary key={"canvas-" + tabId} name={label("画布", "Canvas")} onError={() => setPlaying(false)}>
              <Drawing key={"drawing-" + tabId} ref={view} agentJob={drawing} onBeginEdit={() => agent.interrupt(tabId)}
                referenceImages={refImages} doc={doc} frame={frame} layer={layer} target={target}
                viewport={active.viewport} onViewport={(viewport) => patchTab(tabId, (tab) => ({ ...tab, viewport }))}
                onZoom={setZoom} pixels={displayPixels} patch={dialogPixels ? undefined : rendered.patch}
                sample={rendered.diffuse} variantId={variant} picker={colorPrefs.picker}
                material={material} materialColor={materialColor} lit={lit} pbr={editor.pbr}
                onPbr={(pbr) => patchEditor({ pbr })} valueCheck={active.valueCheck}
                tool={tool} fg={brushFg} bg={bg} brush={brush} eraserBrush={eraserBrush}
                onTolerance={(tolerance, source) => patchBrush({ tolerance }, source)}
                onBrushSize={(size, tool) => patchBrush(tool === "spray" || tool === "jumble" ? { sprayRadius: size } : { width: size }, tool)}
                grid={editor.grid} checker={canvasChecker} space={space}
                symmetry={editor.symmetry} onSymmetry={(symmetry) => patchEditor({ symmetry })}
                guides={editor.guides} onGuides={(guides) => patchEditor({ guides })}
                context={context}
                controlBarDock={active.splitView.enabled ? undefined : canvasLayout.dock} fitShortcut={shortcut("fit")}
                frameDiff={frameDiffData?.overlay ?? null}
                tile={editor.tile} frameCache={frameCache} onion={editor.onionEnabled !== onionHeld ? editor.onion : null}
                playing={playing} selection={selection} floating={floating} onPause={() => setPlaying(false)}
                move={move} onBeginMove={beginLayerMove} onMove={commitLayerMove} onMoveError={fail}
                onColor={pickColor} onHover={updateHover} onPointerActionChange={setPointerAction} onSelect={setSelection} onDraft={setDraft}
                onPaint={(target, pixels, dirty, color) => commitPaint(target, pixels, tabId, dirty, color)}
                stamp={stamp} onTiles={(sample) => {
                  const set = doc.tilesets?.find(item => item.id === sample.tilesetId);
                  if (set) patchEditor({ tiles: { ...selectTileset(editor.tiles, set), stamp: sample.stamp, mode: "stamp" } });
                }} onDocumentDraft={setDocumentDraft}
                onTilePaint={(base, draft) => editDocument(current => mergeTileStroke(current, base, draft), tabId,
                  label("绘制瓦片", "Paint tiles"))} onText={placeText} onError={fail}
                selectionOptions={selectionOptions} onBeginFloat={(copy) => beginFloat(false, copy)} onFloat={setFloat} onDropFloat={dropFloat}
                onReferencePreview={setReferenceDraft} onReferenceMove={(id, x, y) => editDocument((doc) => transformReferenceLayer(doc, id, { x, y }))}
                overlay={{ mode: editor.annotation, name: editor.annotationName, hold: editor.hold, hiddenIds: editor.hidden,
                  visible: editor.annotationsVisible, selectedId: editor.annotationId, projectPath: active.path,
                  playheadMs: frameTimes[frame],
                  motionPath: motionTarget ? { nodes: motionNodes,
                    onMove: commitMotionNode }
                    : editor.motion.target ? null : undefined,
                  onMetadataChange: changeMetadata, onSelectAnnotation: (annotationId) => patchEditor({ annotationId }) }} />
              {compared && <div className="snapshot-view" onPointerDown={() => setComparingSlot(null)}>
                <Artwork width={compared.width} height={compared.height} pixels={compared.pixels}
                  className={active.valueCheck ? "value-check-art" : undefined} label={label("历史快照", "History snapshot")} maxSide={500} />
              </div>}
              {active.splitView.enabled && <>
                <div className="split-divider" role="separator" aria-orientation="vertical" tabIndex={0}
                  aria-label={label("调整分屏比例", "Resize split view")}
                  aria-valuemin={Math.round(canvasLayout.minimum * 100)} aria-valuemax={Math.round(canvasLayout.maximum * 100)}
                  aria-valuenow={Math.round(canvasLayout.ratio * 100)}
                  onKeyDown={(event) => {
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault(); event.stopPropagation();
                    const next = event.key === "Home" ? 0 : event.key === "End" ? 1
                      : canvasLayout.ratio + (event.key === "ArrowLeft" ? -0.05 : 0.05);
                    changeSplit({ ...active.splitView, ratio: canvasLayout.constrain(next) });
                  }}
                  onPointerDown={(event) => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
                    if (bounds.width) changeSplit({ ...active.splitView, ratio: canvasLayout.constrain((event.clientX - bounds.left) / bounds.width) });
                  }} />
                <Suspense fallback={null}>
                  <LazySplitViewport pixels={compared?.width === doc.width && compared.height === doc.height ? compared.pixels : rendered.diffuse}
                    live={!compared && drawing ? { job: drawing, doc, frame, variant } : undefined}
                    width={doc.width} height={doc.height} pbrPixels={lit} view={active.splitView} onViewChange={changeSplit} locale={settings.locale} />
                </Suspense>
              </>}
              </PanelBoundary>
              </div>
              <ToolControls tool={tool} context={context} library={brushLibrary} setLibrary={setBrushLibrary}
                picker={colorPrefs.picker} changePicker={(patch) => setColorPrefs((old) => ({ ...old, picker: { ...old.picker, ...patch } }))}
                move={move} setMove={setMove} moveSelectedOnly={moveSelectedOnly} onMoveAuto={(auto) => {
                  setMoveSelectedOnly(false);
                  setMove((old) => ({ ...old, auto }));
                }}
                moveCount={picked.ids.length} frameCount={frameRange.length} brush={brush} changeBrush={patchBrush} customPattern={() => showModal({ kind: "dither" })}
                editRamp={() => showModal({ kind: "ramp" })} selection={selection} floating={floating} transform={transform}
                transformTitle={transformTitle} canTransform={!transformBlocked}
                selectionOptions={selectionOptions} changeSelection={(patch) => setSelectionOptions((prev) => ({ ...prev, ...patch }))}
                onTool={pickTool} onManageBrushes={() => showModal({ kind: "brushes" })} onCaptureBrush={captureStamp}
                onText={() => showModal({ kind: "pixelText" })} hasStamp={Boolean(stamp)} shortcut={shortcut}
                mode={editor.annotation} annotationName={editor.annotationName} hold={editor.hold} onMode={selectAnnotationMode}
                onName={(annotationName) => patchEditor({ annotationName })} onHold={(hold) => patchEditor({ hold })}
                zoom={zoom} view={canvasActions} showMenu={showMenu}
                dock={canvasLayout.dock} />
              {refBoardOpen && (
                <OverlayBoundary close={() => setRefBoardOpen(false)}>
                  <LazyReferenceBoard open={refBoardOpen} onClose={() => { setRefBoardOpen(false); view.current?.focus(); }}
                    onPickColor={pickColor} readNativeImage={runtime ? readPixels : undefined} copiedImage={() => internalClipboard.current} />
                </OverlayBoundary>
              )}
            </div>
            <div className="timeline-host" hidden={focus} ref={timelineHost} onPointerDownCapture={settle} onFocusCapture={settle}>
              <PanelBoundary key={"frames-" + tabId} name={label("时间轴", "Timeline")} onError={() => setPlaying(false)}>
              <Suspense fallback={<div className="timeline-placeholder" style={{ height: timelineHeight }} />}>
              {paintReady ? <LazyTimeline key={"timeline-" + tabId} doc={doc} frameIndex={frame} activeLayerId={doc.layers[layer].id}
              temporaryAudio={editor.temporaryAudio} onTemporaryAudioChange={temporaryAudio => patchEditor({ temporaryAudio }, tabId)}
              agentJob={drawing} variantId={variant}
              bindings={bindings}
              playing={playing} selectedTagId={editor.timelineTag} onionEnabled={editor.onionEnabled !== onionHeld} onionSettings={editor.onion} onionHoldKey={shortcut("holdOnion")} projectPath={active.path}
              onFrameRange={updateFrameRange} onSelect={selectTimelineCell} onDocumentChange={(next, title) => {
                if (!settle()) return false;
                setPlaying(false);
                return editDocument(() => next, tabId, title);
              }}
              onReviewAlignment={(selected, mode) => showModal({ kind: "alignFrames", tabId, selected, mode })}
              onPlayingChange={(value) => { settle(); setPlaying(value); }}
              onSelectedTagChange={(timelineTag) => {
                // A deleted Tag can be cleared underneath a still-valid temporary loop.
                patchEditor(timelineTag === null ? { timelineTag } : { timelineTag, previewLoop: undefined });
              }}
              loop={previewLoop} onLoopChange={previewLoop => patchEditor({ previewLoop })}
              speed={editor.previewRate ?? 1} onSpeedChange={previewRate => patchEditor({ previewRate })}
              zoom={editor.timelineZoom ?? 1} onZoomChange={timelineZoom => patchEditor({ timelineZoom })}
              collapsed={focus || timelineCollapsed} onCollapseChange={setTimelineCollapsed}
              dropped={droppedFrames}
              onOnionChange={(onionEnabled, onion) => patchEditor({ onionEnabled: onionEnabled !== onionHeld, onion })}
              renderThumbnail={(index) => <FrameThumbnail doc={rawDoc!} index={index} variantId={variant}
                source={thumbnailSource} cache={frameCache} />} height={timelineHeight} onHeightChange={(timeline) => adjust({ timeline })} />
                : <div className="timeline-placeholder" style={{ height: timelineHeight }} />}
              </Suspense>
              </PanelBoundary>
            </div>
          </> : <PanelBoundary name={label("主页", "Home")}><Suspense fallback={null}>{home}</Suspense></PanelBoundary>}
        </main>
        {!focus && sidebarOpen && doc && editor && active && <PanelBoundary key={"inspector-" + tabId} name={label("属性", "Inspector")} onError={() => setPlaying(false)}>
          <Inspector key={tabId} layout={layout} adjust={adjust} moveTool={() => pickTool("move", true)} doc={doc} frame={frame} layer={layer} pixels={rendered.diffuse}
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
          fg={brushFg} bg={bg} variant={variant} liveRecolor={editor.liveRecolor}
          tab={inspectorPage(editor, layoutControls.followInspector && !layout.maximize && !editor.renamingLayer,
            tool === "metadata" && annotationOwner === tabId, doc.layers[layer].kind === "tilemap" && (!editor.pbr || editor.pbr.channel === "diffuse"))}
          scrollPositions={editor.inspectorScroll} selectTab={selectInspector} edit={(apply, title) => editDocument(apply, tabId, title)} error={fail} selectLayer={selectLayer}
          selectedIds={picked.ids} layerAction={layerAction} runLayerCommand={runLayerCommand} appendLayer={appendLayer}
          layerList={layerList} layerListState={editor} patchLayerList={patchEditor} layerCommands={layerCommands}
          setVariant={(variant) => patchEditor({ variant })} setLiveRecolor={(liveRecolor) => patchEditor({ liveRecolor })}
          choose={pickColor} editColor={(index) => showModal({ kind: "color", target: index })} selectColor={selectColor}
          editVariant={(id) => showModal({ kind: "variant", id })} renamingLayer={editor.renamingLayer} locatedLayer={editor.locatedLayer} renameLayer={renameLayer}
          importReference={importReference} solo={soloLayer} settleLayerEdit={settle} showMenu={showMenu} setOpacityDraft={setOpacityDraft}
          engine={{
            hiddenIds: editor.hidden, onSetAnnotationHidden: (id, hidden) => {
              const next = new Set(editor.hidden);
              if (hidden) next.add(id); else next.delete(id);
              patchEditor({ hidden: next });
            },
            selectedId: editor.annotationId, onSelectAnnotation: selectEngineAnnotation,
            onLocateAnnotation: locateAnnotation,
            overlayVisible: editor.annotationsVisible, onOverlayVisibleChange: (annotationsVisible) => patchEditor({ annotationsVisible }),
            onMetadataChange: changeMetadata, projectPath: active.path,
            onBeginFrameEdit: playing ? () => changeCell(frame) : undefined,
            onFrameEventsChange: (frameId, events) =>
              editDocument((doc) => ({ ...doc, frames: doc.frames.map(f => f.id === frameId ? { ...f, events } : f) })),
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
                  gridKind: iso ? "isometric" : "orthogonal" } }),
                tabId, label("网格形态", "Grid shape"));
              }} />
          </div></section>
          <LazyTiles width={doc.width} height={doc.height} pixels={rendered.diffuse} tileConfig={doc.tileConfig}
            view={editor.tile} onViewChange={(tile) => patchEditor({ tile })}
            onTileConfigChange={(tileConfig) => editDocument((doc) => ({ ...doc, tileConfig }), tabId, label("瓦片网格设置", "Tile grid settings"))}
            onCreateTemplate={({ doc }) => addTemplate(doc, "autotile")}
            nativeTiles={{ doc, view: editor.tiles, onSelectLayer: selectLayer, onViewChange: (tiles) => patchEditor({ tiles }),
              onDocumentChange: (next, title) => editDocument(() => next, tabId, title) }} /></>}
          lighting={editor.pbr ? <LazyPbr doc={doc} pixels={rendered.diffuse} frame={materialFrame ?? undefined}
            view={editor.pbr} onViewChange={(pbr) => {
              if (pbr.channel !== editor.pbr?.channel) settle();
              patchEditor({ pbr });
            }} onDocumentChange={(apply, title) => {
              settle();
              editDocument(apply, tabId, title);
            }} />
            : <p role="status" className="panel-loading">{label("正在加载…", "Loading…")}</p>} />
        </PanelBoundary>}
      </div>
      <StatusBar key={tabId} active={active} tabs={state.tabs} locale={settings.locale} focus={focus || noDoc || !sidebarOpen}
        agentDraft={agentDraft && {
          name: draftOwner ? displayTabName(draftOwner) : agentDraft.sourcePath ? basename(agentDraft.sourcePath)
            : agentDraft.name || label("Agent 草稿", "Agent draft"),
          count: pendingDrafts.length,
          open: () => showModal({ kind: "recovery", recoveryId: agentDraft.docId }),
        }}
        file={statusFile} fileDetail={fileDetail} action={statusAction()} diff={diffStatus} wrap={wrapStatus} issues={issues}
        busy={!!currentSync?.running} cursorRef={cursorStatus} width={doc?.width ?? 1} pixels={rendered.diffuse}
        homeHint={label("默认画布", "Default canvas") + ` · ${settings.defaultCanvas.width}×${settings.defaultCanvas.height} · ${Math.min(settings.defaultCanvas.fps, MAX_DEFAULT_FPS)} fps`}
        switchLanguage={() => changeSettings({ ...settingsRef.current, locale: settingsRef.current.locale === "zh-CN" ? "en-US" : "zh-CN" })}
        onReview={() => openSaves(tabId)} onSelect={switchDocument} onRetrySync={syncProfiles}
        onManage={profileId => showModal({ kind: "export", profileId })}
        openActions={openActions} onRetrySave={(id, as, path) => { void saveDocument(id, as, path); }}
        onDismiss={issue => setIssues(previous => previous.filter(item => item !== issue))} />
    </div>
    {menu && modal?.kind !== "home" && <Popup menu={menu} close={closeMenu}
      ariaLabel={contextTab ? displayTabName(contextTab) : undefined} badges={projectBadges} />}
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
      <OverlayBoundary close={() => setTourOpen(false)}>
        <LazyOnboardingTour key={noDoc ? "home" : "editor"} home={noDoc} locale={settings.locale}
          onComplete={finishTour} onPractice={signal => openSample("fox", signal)} />
      </OverlayBoundary>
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
      <OverlayBoundary close={() => setDismissedUpdateVersion(updateState.version)}>
        <LazyUpdateToast
          version={updateState.version}
          currentVersion={installInfo?.currentVersion ?? updateState.currentVersion}
          locale={settings.locale}
          onView={openUpdateDialog}
          onDismiss={() => setDismissedUpdateVersion(updateState.version)}
        />
      </OverlayBoundary>
    )}
    {paletteOpen && <OverlayBoundary close={() => setPaletteOpen(false)}>
      <LazyCommandPalette key={paletteOpen} mode={paletteOpen} items={paletteItems} locale={settings.locale} bindings={bindings}
        onMode={openPalette} onClose={selection => {
          setPaletteOpen(false);
          // Reveal a chosen location or project. Cancelling search keeps the drawer open.
          if (hubOpen && selection && (paletteOpen === "navigate" || selection.kind === "project")) {
            setHubOpen(false);
            view.current?.focus();
          }
        }} />
    </OverlayBoundary>}
    {historyAnchor && active && <OverlayBoundary close={() => { setHistoryAnchor(null); setComparingSlot(null); }}><LazyHistory history={active.history} snapshots={active.historySnapshots} comparingSlot={comparingSlot}
      locale={settings.locale} anchor={historyAnchor} onJump={jumpHistory} onRestorePoints={runtime ? keys.restorePoints : undefined}
      onCompareSnapshot={setComparingSlot} onClose={() => { setHistoryAnchor(null); setComparingSlot(null); }}
      onSaveSnapshot={(slot) => {
        const { width, height } = active.doc;
        updateWorkspace((state) => setTabSnapshot(state, active.id, slot, { width, height, pixels: rendered.diffuse,
          frameIndex: frame, timestamp: Date.now(), label: active.doc.name }));
      }} /></OverlayBoundary>}
    <OverlayBoundary key={modal?.kind === "motionPreview" ? "motion" : modal?.kind ?? (macro ? "macro" : "none")} close={() => { closeModal(); setMacro(null); }}
      fallback={<div className="app-overlay-loading" role="status">{label("正在加载…", "Loading…")}</div>}>
      {modal?.kind === "home" && <Dialog title={label("主页", "Home")} icon={FolderOpen} className="project-launcher"
        close={() => menu ? closeMenu() : closeModal()}>
        {home}
        {menu && <Popup menu={menu} close={closeMenu} />}
      </Dialog>}
      {modal?.kind === "largeMap" && <LazyLargeMapPreview doc={modal.doc} close={closeModal} />}
      {(modal?.kind === "settings" || modal?.kind === "keys") && <LazyShortcutEditor initialTab={modal.kind === "keys" ? "keys" : "general"} settings={settings} commands={shortcutCommands()} onClose={closeModal}
        bindings={bindings} onCheckUpdates={openUpdateDialog}
        saveError={issues.find(issue => issue.source === "settings")?.text} onRetrySave={() => persistSettings(settingsRef.current)}
        onSettingsChange={(next, options) => changeSettings(mergeSettings(settings, next, settingsRef.current), options)} />}
      {modal?.kind === "compare" && active && <LazyVisualDiff key={tabId} tab={active}
        review={lastAgentEdit} showAgent={modal.agent} variant={variant} onClose={closeModal} />}
      {modal?.kind === "deleteLayers" && <Dialog title={modal.count === modal.hiddenCount
        ? label("删除隐藏图层？", "Delete hidden layers?")
        : label(`删除所选的 ${modal.count} 个图层？`, `Delete ${modal.count} selected layers?`)} icon={AlertTriangle} close={closeModal}>
        <p className="confirm-message" role="alert">{label(
          `将从所有帧删除 ${modal.count} 个图层，其中包含 ${modal.hiddenCount} 个隐藏图层。`,
          `This will delete ${modal.count} ${modal.count === 1 ? "layer" : "layers"} across all frames, including ${modal.hiddenCount} hidden.`,
        )}</p>
        <div className="dialog-footer" {...confirmationEvents}>
          <button type="button" className="secondary" data-initial-focus onClick={closeModal}>{label("取消", "Cancel")}</button>
          <button type="button" className="danger" onClick={() => {
            closeModal();
            if (!matchesEditTarget(tab(), modal.snapshot)) {
              tell(label("工程已变化，请重新检查所选图层。", "The project changed. Review the selected layers again."));
              return;
            }
            layerAction("delete", modal.ids, true);
          }}>{label("确认删除", "Delete layers")}</button>
        </div>
      </Dialog>}
      {modal?.kind === "flatten" && <Dialog title={label("拼合图像？", "Flatten image?")} icon={AlertTriangle} close={closeModal}>
        <p className="confirm-message" role="alert">{label(
          `拼合所有帧会丢弃 ${modal.hiddenCount} 个隐藏图层。要保留这些图层，请取消并选择「合并可见图层」。`,
          `Flattening all frames will discard ${modal.hiddenCount} hidden ${modal.hiddenCount === 1 ? "layer" : "layers"}. To keep them, cancel and choose “Merge visible”.`,
        )}</p>
        <div className="dialog-footer">
          <button type="button" className="secondary" data-initial-focus onClick={closeModal}>{label("取消", "Cancel")}</button>
          <button type="button" className="danger" onClick={() => {
            closeModal();
            if (!matchesEditTarget(tab(), modal.snapshot)) {
              tell(label("工程已变化，请重新检查图层后再拼合。", "The project changed. Review the layers before flattening again."));
              return;
            }
            flattenImage();
          }}>{label("丢弃并拼合", "Discard and flatten")}</button>
        </div>
      </Dialog>}
      {modal?.kind === "isolated" && <LazyIsolatedPixels preview={modal.preview} scope={modal.scope} close={closeModal}
        apply={() => {
          closeModal();
          if (!matchesEditTarget(tab(), modal.snapshot)) {
            tell(label("工程或选区已变化，请重新检查孤点。", "The project or selection changed. Check isolated pixels again."));
            return;
          }
          runFilter("stray");
        }} />}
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
      {modal?.kind === "saves" && <SaveManager tabs={state.tabs} initialId={modal.focusId ?? tabId} review={modal.review} locale={settings.locale}
        issues={issues} save={writeDocument} syncSaved={syncSavedBatch} reload={reloadTabFromDisk} onClose={closeModal} />}
      {modal?.kind === "agentConnect" && <LazyAgentConnect
        drawings={agent.drawings} drawingActions={drawingActions} onReveal={id => { closeModal(); if (id !== tabId) switchDocument(id); }}
        onClose={closeModal} onDemo={tryAgentDrawing} active={active} tabs={state.tabs} assigned={agent.assigned} onAssign={agent.assign}
        speed={agent.speed} onChangeSpeed={agent.changeSpeed} readOnly={agentReadOnly}
        onReadOnlyChange={(value) => { agentReadOnlyRef.current = value; setAgentReadOnly(value); if (value) agent.interruptAll(); }}
      />}
      {modal?.kind === "bmfont" && doc && <LazyBmfont doc={doc} onClose={closeModal} onDone={(msg) => tell(msg)} />}
      {modal?.kind === "stylePipeline" && <LazyStylePipeline doc={doc} onClose={closeModal} onDone={(msg) => tell(msg)} />}
      {modal?.kind === "motionMove" && <LazyMotionMove frame={modal.frame} visible={modal.visible} all={modal.all}
        cancel={closeModal} apply={plan => {
          if (modal.owner?.target && matchesEditTarget(tab(), modal.owner.target)
            && editDocument(base => applyPositionPlan(base, plan, true), tabId, label("移动轨迹节点", "Move motion node"))) closeModal();
        }} />}
      {modal?.kind === "footCheck" && doc && editor && <LazyFootCheck key={tabId} doc={doc} initial={editor.footCheck}
        variant={variant} onDone={(footCheck, target) => {
          closeModal();
          patchEditor({ footCheck });
          if (target === "sockets") {
            setFocus(false);
            patchEditor({ inspector: "engine", annotationsVisible: true });
          } else if (typeof target === "number") {
            setFocus(false);
            if (timelineCollapsed) setTimelineCollapsed(false);
            // A temporary loop masks the Tag. Only leave the range that was actually active.
            if (motionRange && (target < motionRange.from || target > motionRange.to)) {
              patchEditor(previewLoop ? { previewLoop: undefined } : { timelineTag: null });
            }
            changeCell(target);
          }
        }} />}
      {staleEdit && <Dialog title={label("工程已变化", "Project changed")} close={closeModal}>
        <div className="dialog-form">
          <p role="alert">{modal?.kind === "motionPreview"
            ? label("动力学预览已失效，请在目标工程中重新生成预览。", "This motion preview is out of date. Generate it again in the intended project.")
            : modal?.kind === "sprites"
            ? label("素材目标已变化，请在目标工程中重新打开素材库。", "The sprite target changed. Reopen the library in the intended project.")
            : label("编辑目标已变化，请在原工程中重新打开此工具。", "The edit target changed. Reopen this tool in the original project.")}</p>
          {modal?.kind === "sprites" && modal.snapshot && <p className="pp-ellipsis" title={modal.snapshot.path ?? undefined}>
            {modal.snapshot.path ?? modal.snapshot.doc.name}</p>}
          <div className="dialog-footer">
            {originalTab && originalTab !== tabId && tab(originalTab) &&
              <button type="button" className="secondary" onClick={() => {
                closeModal();
                if (tab(originalTab)) switchDocument(originalTab);
              }}>{label("返回原工程", "Return to project")}</button>}
            <button type="button" className="primary" onClick={closeModal}>{label("关闭", "Close")}</button>
          </div>
        </div>
      </Dialog>}
      {(modal?.kind === "motion" || modal?.kind === "motionPreview") && !staleEdit && doc && active && editor && <Dialog
        title={modal.kind === "motion" ? label("像素动力学", "Pixel motion") : label("动力学预览", "Motion preview")}
        close={closeModal} className={modal.kind === "motion" ? "motion-dialog" : "motion-review"} heading={modal.kind === "motionPreview"}>
        <LazyMotion key={tabId} doc={doc} activeFrame={frame} selection={selection}
          tracking={editor.motion} onTrackingChange={(motion) => patchEditor({ motion })} onClose={closeModal}
          review={modal.kind === "motionPreview" ? {
            preview: modal.preview, variant, back: () => showModal({ kind: "motion" }),
            apply: () => {
              const current = tab();
              if (!current || !matchesEditTarget(current, modal.snapshot)) return;
              // Save As can change the base directory while this preview is open.
              const next = withRebasedAttachments(modal.preview.doc, modal.snapshot.path, current.path);
              if (editDocument(() => next, current.id, label("应用动力学", "Apply motion effect"))) closeModal();
            },
          } : undefined}
          onPreview={(preview) => setModal({ kind: "motionPreview", snapshot: active, preview })} locale={settings.locale} />
      </Dialog>}
      {macro && <LazyMacro initial={macro} doc={doc} variant={variant} library={macroLibrary} onLibraryChange={storeActions}
        onOrganizeAssets={() => { setMacro(null); showModal({ kind: "stylePipeline" }); }}
        groups={groups} closeRequest={macroCloseRequest} onSaveFile={saveMacroFile} onRunCurrent={runCurrentMacro}
        onChooseFolder={() => chooseDirectory(label("选择动作宏目录", "Choose a macro folder"))}
        onReviewFolder={reviewFolderMacro} onRunFolder={runFolderMacro} onClose={() => setMacro(null)} locale={settings.locale} />}
    {modal?.kind === "new" && <SizeDialog
      defaults={settings.defaultCanvas}
      initialName={uniqueDocumentName(
        t("document.untitled"),
        state.tabs.map(tabTitle),
      )}
      chooseTemplate={createTemplate}
      cancel={closeModal}
      apply={(w, h, name) => {
        setModal(null); addNewCanvas(freshDocument(name, w, h, settings.defaultCanvas.fps));
      }}
    />}
    {modal?.kind === "resize" && doc && <SizeDialog doc={doc} cancel={closeModal} apply={(w, h, _, anchor) => { if (resize(w, h, anchor)) setModal(null); }} />}
    {modal?.kind === "sheet" && <SheetSliceDialog initialMode={modal.mode}
      defaultFps={Math.min(MAX_DEFAULT_FPS, settings.defaultCanvas.fps)}
      cancel={closeModal}
      onImport={(sliced) => {
        setModal(null);
        addDocument(sliced, null, true);
        tell(label("已导入 " + sliced.frames.length + " 帧", "Imported " + sliced.frames.length + " frames"));
      }}
    />}
    {modal?.kind === "operation" && <OperationDialog kind={modal.operation} preview={previewSource} fg={fg} bg={bg} selection={selection} cancel={closeModal}
      apply={(values) => applyOperation(modal.operation, values)} />}
    {modal?.kind === "dither" && <DitherDialog cancel={closeModal} initial={brushLibrary.customDither?.matrix}
      apply={(matrix) => { patchBrush({ pattern: { kind: "custom", matrix } }); setModal(null); }} />}
    {modal?.kind === "ramp" && <TextDialog title={label("色阶", "Color ramp")}
      label={label("HEX 色值（空格或逗号分隔）", "HEX colors separated by spaces or commas")} value={brush.ramp}
      rampFallback={tool === "shade" ? label("留空按调色板亮度排序。", "Leave empty to sort the palette by brightness.")
        : tool === "spray" ? label("留空使用前景色。", "Leave empty to spray the foreground color.")
        : label("留空使用前景色和背景色。", "Leave empty to use foreground and background colors.")}
      cancel={closeModal} apply={(ramp) => { patchBrush({ ramp }); setModal(null); }} />}
    {modal?.kind === "color" && (() => {
      const target = modal.target;
      const value = typeof target === "number" ? doc?.paletteVariants.find(({ id }) => id === variant)?.colors[target] ?? doc?.palette[target]
        : target === "fg" ? brushFg : bg;
      const allowRemap = typeof target === "number" && !variant && Boolean(doc);
      return value && <ColorDialog value={value} title={typeof target === "number" ? label("编辑色块", "Edit swatch") : target === "fg" ? label("编辑前景色", "Edit foreground color") : label("编辑背景色", "Edit background color")}
        submitLabel={label("应用颜色", "Apply color")}
        preview={allowRemap ? previewSource : undefined} index={typeof target === "number" ? target : undefined}
        initialRemap={Boolean(editor?.liveRecolor)}
        cancel={closeModal}
        apply={(color, remapOptions) => {
          if (typeof target === "number") {
            if (!paintColor(target, color, remapOptions)) return;
          } else pickColor(color, target === "bg");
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
    {modal?.kind === "confirm" && <ConfirmDialog key={modal.tabId} title={modal.name} path={modal.path} conflict={modal.conflict} progress={modal.progress} cancel={closeModal} answer={(save) => {
      if (modalRef.current === modal) setModal(null, save ? "save" : "discard");
    }} />}
    {modal?.kind === "sprites" && !staleEdit && <SpriteLibrary doc={modal.snapshot ? doc : null} title={title}
      target={modal.snapshot && { name: displayTabName(modal.snapshot), path: modal.snapshot.path }}
      captureHint={shortcutTitle(label("收藏为素材", "Capture sprite"), "captureSprite")}
      capture={modal.capture} selection={modal.snapshot?.selection ?? null}
      layerIds={modal.layerIds} frameIds={modal.frameIds} variant={modal.variant} onClose={closeModal} blank={freshDocument}
      onOpen={(project) => { addDocument(project, null, true); closeModal(); }}
      onInsert={(next) => {
        const target = modal.snapshot;
        if (!target || !matchesEditTarget(tab(), target)) return;
        if (!editDocument(() => next, target.id, label("插入素材", "Insert sprite"))) return;
        patchEditor({ inspector: "paint", solo: null, pbr: null }, target.id);
        closeModal();
        tell(label("素材已放到新图层", "Sprite placed on a new layer"));
      }} />}
    {modal?.kind === "restorePoints" && <RestorePoints key={JSON.stringify([tabId, active?.path])} doc={doc} tabId={tabId} path={active?.path ?? null}
      pending={recoverySnapshots.length} onRecover={() => showModal({ kind: "recovery" })} onClose={closeModal}
      onCopy={(snapshot, sourcePath) => {
        if (needsMapViewport(snapshot)) { showModal({ kind: "largeMap", doc: snapshot }); return; }
        addDocument(pointCopy(snapshot, label("-副本", "-copy"), sourcePath), null, true);
        setModal(null);
        tell(label("已打开还原点副本", "Restore point opened as a copy"));
      }} />}
    {modal?.kind === "recovery" && <RecoveryDialog snapshots={recoverySnapshots} initialId={modal.recoveryId} cancel={closeModal} resolve={recover} />}
    {modal?.kind === "export" && active && doc && <ExportDialog doc={doc} path={active.path} frame={frame} selectedTagId={editor?.timelineTag} slotItems={modal.slotItems}
      profileId={modal.profileId} cancel={closeModal}
      saveProfile={(profile) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.some(({ id }) => id === profile.id)
        ? doc.exportProfiles.map((item) => item.id === profile.id ? profile : item) : [...doc.exportProfiles, profile] }))}
      deleteProfile={(id) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.filter((profile) => profile.id !== id) }))}
      run={runExport} />}
    {modal?.kind === "liveFx" && previewSource && <LiveFxDialog preview={previewSource} layerId={modal.layerId}
      cancel={closeModal} apply={(liveFx) => {
        if (editDocument((doc) => updateLayer(doc, modal.layerId, { liveFx }), tabId, label("实时图层特效", "Live layer effects"))) setModal(null);
      }} />}
    {modal?.kind === "alignFrames" && !staleEdit && active && doc && <AlignFramesDialog doc={doc} selected={modal.selected} initialMode={modal.mode} cancel={closeModal}
      apply={plan => {
        const current = tab();
        if (!current || current.id !== modal.tabId || current.revision !== active.revision) return;
        if (editDocument(d => {
          const next = applyPositionPlan(d, plan, true);
          if (next === d && (plan.moves.length || plan.overBudget)) throw new Error(label("无法对齐帧，请检查目标图层和工程像素上限。",
            "Frames could not be aligned. Check the target layers and project pixel limit."));
          return next;
        }, modal.tabId, label("对齐帧", "Align frames"))) closeModal();
      }} />}
    {modal?.kind === "batch" && previewSource && <BatchDialog preview={previewSource} fg={fg} bg={bg} hasSelection={!!selection} cancel={closeModal}
      apply={(scope, op) => {
        if (currentChannel.current !== "diffuse" || workspace.current.activeTabId !== tabId) return;
        setModal(null);
        if (op.kind === "filter") runFilter(op.filter, op.values, scope);
        else editDocument((doc) => batchTransformCels(doc, scope, op).doc, tabId, label("跨帧批量变换", "Batch cel transform"));
      }} />}
    {modal?.kind === "modifySelection" && doc && selection && <SelectionDialog kind={modal.operation} cancel={closeModal}
      apply={(size, placement) => {
        if (modal.operation === "stroke" && target && !target.alphaLock) {
          const edit = strokeSelection(target.pixels, doc.width, doc.height, selection, unpackRgba(parseColor(brushFg)), size, placement);
          if (edit.dirty) commitPaint(target, edit.pixels, tabId, edit.dirty, brushFg);
        } else {
          const mask = modal.operation === "expand" ? expandSelection(selection, size)
            : modal.operation === "contract" ? contractSelection(selection, size) : borderSelection(selection, size);
          setSelection(mask && combineSelections(mask, rectangleSelection(fullCanvas(doc), doc.width, doc.height), "intersect"));
        }
        setModal(null);
      }} />}
    {modal?.kind === "brushes" && doc && active && <BrushDialog brushes={doc.customBrushes ?? []} captured={Boolean(stamp)}
      revision={active.revision} undo={() => { if (tab()?.id === tabId && tab()?.revision === active.revision) historyStep(false); }}
      cancel={closeModal} save={saveStamp} pick={loadStamp} remove={removeStamp} />}
    {(modal?.kind === "pixelText" || modal?.kind === "pixelTextAt") && <PixelTextDialog fg={brushFg} bg={bg} cancel={closeModal}
      initial={textStamp?.draft} placeNow={modal.kind === "pixelTextAt"} apply={(raster, draft) => {
        setTextStamp({ ...raster, fg: brushFg, draft });
        setModal(null);
        if (modal.kind === "pixelTextAt") placeText(modal.point, raster);
      }} />}
    {modal?.kind === "pixelate" && <PixelateDialog palette={doc?.palette ?? PALETTE_PRESETS[0].colors} cancel={closeModal}
      apply={(pixels, width, height, name, colors) => {
        const doc = freshDocument(name, width, height, settings.defaultCanvas.fps);
        const id = "cel_" + crypto.randomUUID();
        const layer = doc.layers[0].id;
        setModal(null);
        addDocument({ ...doc, palette: colors.length ? [...colors] : doc.palette, celStore: new Map([[id, pixels]]),
          frames: [{ ...doc.frames[0], cels: { [layer]: id } }] }, null, true);
      }} />}
    </OverlayBoundary>
  </>;
}

function toolActivity(tool: Tool, shortcut: (id: ShortcutId) => string,
  rightClickAction: RightClickAction, shade: BrushSettings["shadeDirection"], eraserWidth: number): StatusAction {
  const title = toolName(tool);
  const cancel = () => [shortcut("cancel"), t("common.cancel")].filter(Boolean).join(" ");
  const quick = rightClickAction === "eraser" ? label(`右键擦除 ${eraserWidth} px`, `Right erase ${eraserWidth} px`)
    : rightClickAction === "picker" ? label("右键取色", "Right pick color") : null;
  switch (tool) {
    case "pencil": {
      const right = quick ?? label("右键背景色", "Right background");
      const hints = [label("Shift 直线", "Shift line"), label("Alt 取色", "Alt sample"), label("Alt + 右拖 调笔宽", "Alt + right-drag width")];
      return { title, hints: quick ? [quick, ...hints] : hints,
        detail: [title, label("左键绘制", "Left draw"), right, ...hints].join(" · ") };
    }
    case "select": case "lasso": {
      const hints = [label("Shift 加选", "Shift add"), label("Alt 减选", "Alt subtract"), label("Shift + Alt 交集", "Shift + Alt intersect")];
      const transform = [shortcut("transform"), label("变换", "Transform")].filter(Boolean).join(" ");
      return { title, hints, detail: [title, ...hints, label("Ctrl 拖动复制", "Ctrl-drag copies"), transform].join(" · ") };
    }
    case "wand": return { title, hints: [label("横拖调容差", "Drag for tolerance"), label("Shift 加选 · Alt 减选", "Shift add · Alt subtract"), cancel()] };
    case "fill": {
      const hints = [label("按住预览", "Hold to preview"), label("横拖调容差 · 松开填色", "Drag for tolerance · Release to fill")];
      return { title, hints: quick ? [quick, ...hints, cancel()] : [...hints, label("右键背景色", "Right background"), cancel()] };
    }
    case "picker": return { title, hints: [label("拖动预览，松开取色", "Drag to preview"), label("左键前景 · 右键背景", "Left foreground · Right background"), cancel()] };
    case "shade": {
      const left = shade === "darken" ? label("左键压暗", "Left darken") : label("左键提亮", "Left lighten");
      const inverse = shade === "darken" ? label("右键提亮", "Right lighten") : label("右键压暗", "Right darken");
      return { title, hints: quick ? [quick, left] : [left, inverse] };
    }
    case "metadata": return { title, hints: [label("拖动标注", "Drag annotations"), label("引擎检查器可精确编辑", "Edit precisely in Engine inspector")] };
    case "move": return { title, hints: [label("拖动移动图层", "Drag to move"), label("Shift 锁轴 · 右键选层", "Shift locks axis · Right-click to pick"), label("方向键微调", "Arrows nudge")] };
    case "hand": return { title, hints: [label("拖动平移", "Drag to pan"), [shortcut("fit"), label("适应窗口", "Fit view")].filter(Boolean).join(" ")] };
    case "bezier": return { title, hints: [label("拖出曲线", "Drag a curve"), label("调整控制点后确认", "Adjust handles, then confirm"),
      ...(quick ? [label("起笔时", "On start") + " · " + quick] : [])] };
    case "text": return { title, hints: [label("单击画布放置文字", "Click to place text")] };
    default: return { title, hints: quick ? [quick] : undefined };
  }
}
