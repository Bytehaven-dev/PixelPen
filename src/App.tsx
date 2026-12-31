import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, SyntheticEvent } from "react";
import { flushSync } from "react-dom";
import { useStableHandlers } from "./hooks";
import { hitsWindowClose, useWindowCloseNotice } from "./components/WindowCloseNotice";
import { useRescueWorkspace } from "./app/rescueWorkspace";
import { trackSubscription } from "./app/subscription";
import { recordDiagnostic } from "./core/diagnostics";
import { Box } from "lucide-react";
import { tryCreateMaterial3D } from "./core/material3d/maps";
import { activateSource, applySpriteLighting, tryCopyHeightToPaintedNormal, tryHasPaintedNormal, materialChannel, modelChanged,
  trySetMaterialNormalSource, spriteBaseView, surfaceStroke, wouldDiscardUV } from "./core/material3d/workspace";
import type { EditChannel, MaterialControls, MaterialDisplay } from "./core/materialControls";
import type { NormalBrushMode } from "./core/normal/brush";
import { stampNormalSurface } from "./core/normal/brush";
import { createMaterialPreviewReader, materialPreviewFrame, normalCanvasPixels } from "./core/normal/display";
import type { Material3DChannel } from "./core/material3d/types";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm as confirmDialog, open, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { Update } from "@tauri-apps/plugin-updater";
import {
  Activity, AlertTriangle, ArrowDownToLine, Blend, Brush, Bookmark, Check, ChevronDown, Clipboard, Clock, Columns2, Contrast, Copy, CornerDownRight, Cpu, Crop,
  Download, Ellipsis, Eye, FileImage, FilePlus2, FileText, Film, FlipHorizontal2, Footprints, FlipVertical2, Focus, Folder, FolderOpen,
  Gamepad2, GitCompareArrows, Grid2X2, Grid3X3, History, Image, Keyboard, Layers, LoaderCircle, Lock, Maximize2, Merge, Moon, Move, Music,
  Palette, PanelLeftOpen, PanelRight, PictureInPicture2, Pin, Play, Plus, SkipForward, Redo2, RefreshCw, Repeat2, RotateCcw, RotateCw,
  Ruler, Save, Scan, Scissors, Search, Settings as SettingsIcon, SlidersHorizontal, Sparkles, Square, Stamp, Sun, Tag, Trash2, Type, Undo2,
  Wand2, WandSparkles, X,
} from "lucide-react";
import { agentHandoff, DrawingActions, DrawingBadge, useAgentDrawings, useAgentFrame } from "./components/AgentDrawing";
import type { DrawingAction } from "./components/AgentDrawing";
import { createAgentBridge } from "./app/agentBridge";
import { agentFailure, agentStampSource, isAgentInterruption } from "./core/agentDrawing";
import { AppError, toAppError, type Result } from "./core/errors";
import { reuseMacroResult } from "./core/macroResult";
import type { AgentDrawing, StreamDrawing } from "./core/agentDrawing";
import { agentFrameList, agentScopeInfo, selectedAgentScope } from "./core/agentWriteScope";
import { agentPhase } from "./core/agentRuntime";
import { forgetAgentArchive, tryVerifyResumeCopy } from "./core/agentRecovery";
import type { ResumeTarget } from "./core/agentRecovery";
import type { AgentDecision, AgentWritePrompt } from "./components/AgentApproval";
import { authorizationBoundary, authorizationTargetValid } from "./core/agentAuthorization";
import { brushPolicy, loadBrushLimit, sanitizeBrushLimit, saveBrushLimit } from "./core/agentBrushPolicy";
import type { AgentWriteScope } from "./core/agentWriteScope";
import { Drawing, usePbrPixels } from "./Drawing";
import { useNormalTrial } from "./app/useNormalTrial";
import type { FloatingEdit, PaintTarget, PointerAction, StrokeDraft, ViewActions } from "./Drawing";
import { changeToolBrush, defaultBrushForTool, initialBrush, readBrushLibrary } from "./core/drawing/brushPresets";
import { HEART_INK, HEART_SIDE, heartProgress, heartReferenceImage, nextHeartCell } from "./core/heartPractice";
import { createFoxPracticeGuide, type FoxPalette } from "./core/foxPractice";
import { usePracticeInk } from "./app/usePracticeInk";
import type { BrushSettings } from "./core/drawing/brushPresets";
import { toolContext } from "./core/drawing/toolContext";
import { tryApplyLayerAction, layerOrder, pickLayers } from "./core/layers/multi";
import type { LayerAction, LayerSelection } from "./core/layers/multi";
import { layerCommandState, layerListView, unlistedLayerCount } from "./core/layers/layerList";
import type { LayerCommand, LayerListState } from "./core/layers/layerList";
import { defaultMove, hitLayers, movableLayers, pickPaintLayer, tryMovePixels } from "./core/layers/move";
import type { MoveOptions } from "./core/layers/move";
import { Inspector, ToolControls, toolIcons, ToolRail } from "./Panels";
import { layoutMenu, useWorkspaceLayout } from "./components/WorkspaceLayout";
import { useCanvasLayout } from "./components/useCanvasLayout";
import { inspectorPage } from "./core/inspector";
import type { InspectorTab } from "./core/inspector";
import { canPreviewLighting, createPbrLightingView, lightingSizeLimit, sceneForNormalSource } from "./core/pbr/lightingView";
import { createPlaybackLighting, createPlaybackPresenter } from "./core/pbr/playbackLighting";
import { projectNormalInvertY } from "./core/normal/direction";
import type { OneOffExport, PixelTextDraft } from "./Dialogs";
import { tryApplyRasterBatch, filterAccess, tryFilteredDocument } from "./core/fx/rasterJob";
import { tryRunRasterJob } from "./core/fx/rasterRunner";
import type { FilterKind, OperationKind, OperationValues, RasterJob } from "./core/fx/rasterJob";
import { Dialog, IconButton, label, Popup, scrollToolbar, syncProfilesLabel, templateOptions } from "./ui";
import type { MenuItem, MenuState, OpenMenu, TemplateKind } from "./ui";
import { TitleBar } from "./components/TitleBar";
import { confirmationEvents } from "./components/confirmation";
import { ModalBoundary, OverlayBoundary, PanelBoundary } from "./components/PanelBoundary";
import { readSession, restoreView, scheduleRecovery, SESSION_KEY, sessionTab } from "./core/session";
import type { SessionTab } from "./core/session";
import { pointCopy, recoveryItems } from "./core/restorePoints";
import type { PendingRecovery } from "./core/restorePoints";
import { StartupSplash } from "./components/StartupSplash";
import { materialEditorCommands, menuAliases, menuCommandLeaves, uniqueMenuCommands } from "./core/commandPalette";
import type { UiCommandPaletteItem } from "./components/CommandPalette";
import { navigationItems } from "./core/navigation";
import type { Destination, PaletteMode } from "./core/navigation";
import { SegmentedControl } from "./components/ui/Controls";
import { PixelTooltipHost } from "./components/ui/PixelTooltip";
import { DocTabStrip } from "./components/DocTabStrip";
import { toolActivity } from "./app/toolActivity";
import { detectDesktopPlatform, formatWindowTitle } from "./core/windowState";
import { Artwork, decodeLocalImage, FrameThumbnail, frameThumbnailSource } from "./Artwork";
import type { ArtworkPatch } from "./Artwork";
import { allTools, cycleTool, installShortcuts, isSelectionTool, mergeShortcuts, resolveTool, shortcutCommands, shortcutLabelMap, shortcutSearchNames, toolFamily, toolName, toolSearchKeywords } from "./shortcuts";
import type { ShortcutActions, ShortcutId, Tool, ToolFamily } from "./shortcuts";
import type { AnnotationMode } from "./components/MetadataOverlay";
import { actionGroups, generatesNormals, macroKey, MACRO_FILE_SUFFIX, normalMacroReview, readMacroLibrary, writesFiles } from "./core/macros";
import type { MacroLibrary, NormalMacroApproval } from "./core/macros";
import { createMacroRunner } from "./app/macros";
import { validateFootCheck } from "./core/motion/footContact";
import type { TemporaryAudio } from "./components/Timeline/AudioTrack";
import { selectTileset, tilePaletteForDocument } from "./core/tiles/palette";
import type { TilemapPaletteView } from "./core/tiles/palette";
import * as bridge from "./core/bridge";
import { createDiskReader, createProfileSync, createProjectWriter, diskConflict, importFiles, queueFile, saveWithReview,
  type FileJob, type Review, type WriteResult } from "./app/files";
import type { FilePrompt } from "./components/FileReviewDialog";
import type { FileChoice, FileReview } from "./core/fileReview";
import { createCloseFlow, createRecovery, createRestore, recoverySession, type CloseApproval } from "./app/recovery";
import { pngSequencePaths } from "./core/pngSequence";
import { sampleNames } from "./core/sampleNames";
import { createRequestSequence } from "./core/requestSequence";
import type { InstallInfo, RecoverySnapshot, SampleKind } from "./core/bridge";
import { adjacentTab, cleanNeighbors, createWorkspace, openTab, closeTab, switchTab, reorderTab, uniqueDocumentName, markDirty, markSaved, isTabDirty, setTabSnapshot, setTabView } from "./core/workspace";
import type { DocTab, SplitView, WorkspaceState } from "./core/workspace";
import { applyCommand, captureCelPatch, documentDiff } from "./core/history";
import type { HistoryEntry, HistorySnapshotSlot } from "./core/history";
import { createFrameCache, createFramePool } from "./core/frameCache";
import { compositeFrame, prepareStrokeComposite } from "./core/compositor";
import { MAX_CUSTOM_BRUSHES, PROJECT_EXTENSION, referencedCelIds } from "./core/types";
import { reframeOffset, TEMPLATE_SIZE } from "./core/canvasSize";
import { tryProjectBudget } from "./core/projectBudget";
import type { ExportProfile, GameMetadata, LayerId, PixelDocument, Pixels, Point, Rect, SelectionMask } from "./core/types";
import { tryAddLayer, tryAddGroup, tryMergeDown, tryMergeVisible, artMergePlan,
  tryFlattenAll, tryUpdateLayer, transformReferenceLayer, tryTransformReferenceLayer, tryAddReferenceLayer,
  isLayerEffectivelyLocked, isLayerEffectivelyVisible, tryToggleClippingMask, toggleSolo } from "./core/layers";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { validSide } from "./core/canvasSize";
import { formatColor, packRgba, parseColor, tryParseColor, unpackRgba } from "./core/palette/color";
import type { RgbaImage } from "./core/palette/color";
import type { PickerOptions } from "./core/palette/eyedropper";
import type { PaperDollChange } from "./components/PaperDollPanel";
import { appendUniqueColors, tryLiveRecolor, paletteSlotIssue, trySetPaletteColor, visibleRecolorView } from "./core/palette/ops";
import { pushRecentColor, readColorPreferences, toggleFavorite } from "./core/palette/recent";
import { tryUpsertPaletteVariant } from "./core/palette/swap";
import type { OnionSettings } from "./core/timeline/onion";
import { computeFrameDiff, previousFrameIndex } from "./core/timeline/frameDiff";
import { applySyncOutcomes, clearIssues, clearOpenIssues, fileStatus, frameDiffMode, reportError, reportIssue, visibleNotice } from "./core/statusBar";
import type { NoticeOptions, OpenRequest, SaveRequest, StatusIssue, StatusNotice, SyncOutcome } from "./core/statusBar";
import { StatusBar } from "./components/StatusBar";
import type { ShowCursor, StatusAction } from "./components/StatusBar";
import { usePopupPresence } from "./components/ui/anchoredPanel";
import type { PreviewLoop } from "./core/timeline/playback";
import { createPlaybackPlan, MAX_DEFAULT_FPS, nextPlaybackFrames, normalizeDurationMs, resolvePreviewLoop, retainPreviewLoop, startPlayback } from "./core/timeline/playback";
import { applyPositionPlan, insertFrame, writeRasterCels } from "./core/timeline/ops";
import { getSocketAtFrame, setSlice9 } from "./core/metadata";
import type { MetadataTransform } from "./core/metadata";
import { changedBounds, preservesLockedAlpha, samePixelBuffer } from "./core/drawing/pixels";
import { centeredSymmetry, radialSegments } from "./core/drawing/symmetry";
import { combineSelections, invertSelection, rectangleSelection } from "./core/selection/mask";
import { borderSelection, contractSelection, expandSelection, strokeSelection } from "./core/selection/modify";
import { wandSelection } from "./core/selection/wand";
import { commitFloating, createFloatingSelection, extractFloating, tryFlipFloating, previewFloating, tryRotateFloatingQuarter, tryScaleFloating, translateFloating } from "./core/selection/transform";
import { alignmentDelta, defaultSelectionOptions, moveOutline, resizeBounds } from "./core/selection/workflow";
import type { SelectionOptions, TransformAction } from "./core/selection/workflow";
import { autoTrim, cropToSelection, scaleCanvas2x, scaleCanvasNearest } from "./core/fx/canvasOps";
import { FLAT_NORMAL_COLOR } from "./core/normal/encoding";
import { tryOrientCanvasCels, targetNormalInvertY } from "./core/normal/transform";
import { withRebasedAttachments } from "./core/metadata/assetPaths";
import { profileSyncKey } from "./core/profileSync";
import { isolatedPixelPreview } from "./core/fx/cleanup";
import { createCenterGuides } from "./core/guides";
import { tryBatchTransformCels } from "./core/selection/batchTransform";
import { rasterCelAccess, rasterScope, rasterTargets, splitMaterialSelection, type BatchCelScope } from "./core/selection/rasterTargets";
import { tryCreateAutoTileTemplate } from "./core/tiles/autotile";
import { tryAddTile, tryAddTilemapLayer, tryAddTilesetAsset, tryCreateTilesetAsset } from "./core/tiles/tilesetOps";
import { transformTileStamp } from "./core/tiles/tilemap";
import { tryMergeTileStroke } from "./core/tiles/paintStroke";
import type { TileTransform } from "./core/tiles/tilemap";
import { createMotionPathReader, moveMotionNode, planMotionMove, toggleMotionTracking, validateMotionTracking, type MotionNode } from "./core/motion/motionPath";
import { getFrameStartTimes } from "./core/motion/audioSync";
import {
  exclusiveMaterialCel, fadeSkinEmission, getPbrBrushColor, materialChannelEnabled, needsEmissionFade, readMaterialFrame,
  setMaterialChannelEnabled, tryWriteMaterialCel,
} from "./core/pbr/materialOps";
import { validateStamp, tryCaptureCustomBrush } from "./core/drawing/customBrush";
import type { StampEntry, StampInk } from "./core/drawing/stampLibrary";
import type { CapturedCustomBrush } from "./core/drawing/customBrush";
import type { PixelTextRaster } from "./core/drawing/pixelText";
import { applyRecentEdit, defaultSettings, mergeSettings, resolveControlBarPosition, resolveRightClickAction, resolveThemeMode, trySaveSettingsChanges } from "./core/settings";
import type { RecentEdit, RecentFile, Settings } from "./core/settings";
import type { AgentReview } from "./core/agentCompare";
import type { LintViolation } from "./core/lint";
import type { HubLintDraft } from "./components/ProjectHubDrawer";
import { resolveElementCenter, runThemeTransition } from "./core/themeTransition";
import type { ThemeOrigin } from "./core/themeTransition";
import { setLocale, t } from "./core/i18n";
import { checkForUpdate, downloadUpdate, friendlyUpdateError, INITIAL_DOWNLOAD_PROGRESS, installUpdateAndRestart, shouldShowUpdateToast } from "./core/updater";
import type { UpdateDialogState } from "./core/updater";
import { basename, chooseSave, readPixels, stem, tabTitle, writePixels } from "./native";
import { parentDirectory, pathKey } from "./core/projectAssets";
import { projectFolders } from "./core/projectHistory";
import { needsMapViewport } from "./core/tiles/mapViewport";
import {
  bindModal, blankPixels, canPaintMaterial, canvasDocument, checkCanvasBudget, checkEditorSize, clamp, cropDocument, currentDoc,
  errorMessage, freshDocument, fullCanvas, imageReference, initialView, matchesEditTarget, tryNormalizedSettings,
  paintTargetFor, pixelsForFrame, reframePixels, runtime, syncDescription,
} from "./app/model";
import type {
  Answer, ClipboardSource, CloseState, EditorView, FrameStroke, HubState, Modal, ModalState, SaveAsTarget, StrokePreview, SyncState,
} from "./app/model";
import {
  AlignFramesDialog, BatchDialog, BrushDialog, ColorDialog, ConfirmDialog, DitherDialog, ExportDialog,
  LazyAgentApproval, LazyAgentBrushControls, LazyAgentConnect, LazyAgentCopyDialog, LazyAgentResumeDialog,
  LazyArtCheck, LazyBmfont, LazyCommandPalette, LazyFileReviewDialog, LazyFootCheck, LazyHistory,
  LazyIsolatedPixels, LazyLargeMapPreview, LazyLicenseDialog, LazyMacro, LazyMaterial3DPanel,
  LazyMaterialExportDialog, LazyMaterialInspector, LazyMotion, LazyMotionMove, LazyOnboardingTour, LazyPbr,
  LazyProjectHub, LazyReferenceBoard, LazyShortcutEditor, LazySplitViewport, LazyStylePipeline, LazyTiles,
  LazyTimeline, LazyUpdateDialog, LazyUpdateToast, LazyVisualDiff, LiveFxDialog, OperationDialog,
  PixelTextDialog, PixelateDialog, PngSequenceDialog, ProjectHome, RecoveryDialog, RestorePoints, SaveManager,
  SelectionDialog, SheetSliceDialog, SizeDialog, SpriteLibrary, TextDialog,
} from "./app/lazyPanels";

const brushKey = "pixelpen.brushes.v1";
const colorKey = "pixelpen.colors.v1";
const OPEN_EXTENSIONS = [PROJECT_EXTENSION, "png", "ase", "aseprite", "gif"];

// A lazy surface has no handlers until its first render commits. Anchored
// panels also dismiss on an outside interaction while their module loads.
function PendingPanel({ anchor, close }: { anchor?: HTMLElement; close: () => void }) {
  useLayoutEffect(() => {
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) close();
    };
    const outside = (event: Event) => {
      if (anchor && event.target instanceof Node && !anchor.contains(event.target)) close();
    };
    document.addEventListener("keydown", cancel, true);
    if (anchor) {
      document.addEventListener("pointerdown", outside, true);
      document.addEventListener("focusin", outside, true);
    }
    return () => {
      document.removeEventListener("keydown", cancel, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [anchor, close]);
  return null;
}

export function App() {
  const [state, setState] = useState(createWorkspace);
  const workspace = useRef(state);
  useRescueWorkspace(workspace, state);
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
  const [pendingSaveReview, setPendingSaveReview] = useState<string>();
  const conflicts = state.tabs.filter((item) => item.diskConflict);
  const agentReviews = useRef(new Map<string, AgentReview>());
  const [agentLockedTabs, setAgentLockedTabs] = useState<ReadonlySet<string>>(() => new Set());
  const [agentScopes, setAgentScopes] = useState<ReadonlyMap<string, AgentWriteScope>>(() => new Map());
  const agentScopesRef = useRef(agentScopes);
  const updateStateRef = useRef<UpdateDialogState>(updateState);
  updateStateRef.current = updateState;
  const pendingUpdateRef = useRef<Update | null>(null);
  const updateCheckRef = useRef<{ foreground: boolean } | null>(null);
  const startupUpdateTimerRef = useRef<number | null>(null);
  const startupUpdateScheduledRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  const openingPaths = useRef(new Map<string, {
    guards: (() => boolean)[];
    result: Promise<Result<string | undefined>>;
  }>());
  const installingUpdateRef = useRef(false);
  const syncAttemptRef = useRef(new Map<string, number>());
  const bindings = useMemo(() => mergeShortcuts(settings.customKeymap), [settings.customKeymap]);
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const shortcutLabels = useMemo(() => shortcutLabelMap(bindings), [bindings]);
  const shortcut = useCallback((id: ShortcutId) => shortcutLabels.get(id) ?? "", [shortcutLabels]);
  const shortcutTitle = (text: string, id: ShortcutId) => [text, shortcut(id)].filter(Boolean).join(" · ");
  const [views, setViews] = useState<Record<string, EditorView>>(() =>
    Object.fromEntries(state.tabs.map(({ id, doc }) => [id, initialView(doc)])),
  );
  const [practice, setPractice] = useState<{
    tabId: string; playedSkin?: string; sidebarOpen?: boolean; heart?: { referenceOpen?: boolean };
    foxPalette?: FoxPalette;
  } | null>(null);
  const heart = practice && practice.tabId === state.activeTabId ? practice.heart : undefined;
  const toolChoiceId = useRef(0);
  const [eraserHold, setEraserHold] = useState<{ tabId: string; heart: boolean } | null>(null);
  // The tool is global. Only the document that started this annotation task follows it.
  const [annotationOwner, setAnnotationOwner] = useState<string | null>(null);
  const [move, setMove] = useState<MoveOptions>(defaultMove);
  // The inspector explicitly targets the layer selection. Keep the normal tool's Auto pick preference intact.
  const [moveSelectedOnly, setMoveSelectedOnly] = useState(false);
  const [selectionOptions, setSelectionOptions] = useState(defaultSelectionOptions);
  const [frameRange, setFrameRange] = useState<string[]>([]);
  const currentAgentFrames = useRef(frameRange);
  useLayoutEffect(() => { currentAgentFrames.current = frameRange; }, [frameRange]);
  const updateFrameRange = useCallback((ids: string[]) => {
    setFrameRange(ids);
    if (ids.length < 2) setMove((old) => old.scope === "selected" ? { ...old, scope: "current" } : old);
  }, []);
  const [regularLibrary, setRegularLibrary] = useState(() => {
    try { return readBrushLibrary(localStorage.getItem(brushKey)); }
    catch (error) { recordDiagnostic("brush.libraryRead", error, null); return readBrushLibrary(null); }
  });
  const savedLibrary = useRef(regularLibrary);
  useEffect(() => {
    if (savedLibrary.current === regularLibrary) return;
    try {
      localStorage.setItem(brushKey, JSON.stringify(regularLibrary));
      savedLibrary.current = regularLibrary;
    } catch { tell(label("笔刷设置无法写入本机，关闭后会丢失。", "Brush settings could not be saved on this device."), true); }
  }, [regularLibrary]);
  const { tool: selectedTool, setTool, fg, setFg, bg, setBg, rememberedTools, setRememberedTools,
    stamp, setStamp, brushLibrary, setBrushLibrary, beginHeart } = usePracticeInk(!!heart, regularLibrary, setRegularLibrary);
  // A hold overrides the visible tool only in the document and ink set that started it.
  const erasing = eraserHold?.tabId === state.activeTabId && eraserHold.heart === !!heart;
  const tool = erasing ? "eraser" : selectedTool;
  useLayoutEffect(() => {
    if (eraserHold && !erasing) {
      ++toolChoiceId.current;
      setEraserHold(null);
    }
  }, [eraserHold, erasing]);
  const brush = useMemo(() => ({ ...(brushLibrary.tools[tool] ?? defaultBrushForTool(tool)),
    rotation: brushLibrary.tools.select?.rotation ?? initialBrush.rotation }), [brushLibrary.tools, tool]);
  const [zoom, setZoom] = useState(1);
  const [space, setSpace] = useState(false);
  // null is idle. While the key is held, show the last hit without changing the active tool.
  const [layerPick, setLayerPick] = useState<string | null>(null);
  const [focus, setFocus] = useState(false);
  // Keep the canvas usable on small windows without rewriting the user's saved layout.
  const [sidebarVisible, setSidebarVisible] = useState(() => !window.matchMedia("(max-width: 680px)").matches);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 680px)");
    const resize = () => setSidebarVisible(!narrow.matches);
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
  // Commands capture the active project, even when the context menu targets a different tab.
  const [pendingMenu, setMenu] = useState<(MenuState & { ownerId: string | null; tabTarget?: string }) | null>(null);
  const menu = pendingMenu?.ownerId === state.activeTabId ? pendingMenu : null;
  useLayoutEffect(() => {
    if (pendingMenu && !menu) setMenu(null);
  }, [pendingMenu, menu]);
  const [pendingModal, publishModal] = useState<ModalState | null>(null);
  const modalRef = useRef<ModalState | null>(null);
  const { blockedByDialog, quitNotice } = useWindowCloseNotice();
  const mapPreviews = useRef<Extract<Modal, { kind: "largeMap" }>[]>([]);
  const [notice, setNotice] = useState<StatusNotice>();
  const [issues, setIssues] = useState<StatusIssue[]>([]);
  const [saving, setSaving] = useState<ReadonlySet<string>>(() => new Set());
  const [sync, setSync] = useState<Record<string, SyncState>>({});
  const [audioRequested, setAudioRequested] = useState(false);
  const [regularBoardOpen, setRegularBoardOpen] = useState(false);
  const refBoardOpen = heart ? heart.referenceOpen !== false : regularBoardOpen;
  const referenceDrop = useRef<((file: string) => void) | null>(null);
  const [dialogPixels, setDialogPixels] = useState<Pixels | null>(null);
  const [splashOpen, setSplashOpen] = useState(true);
  const [splashDone, setSplashDone] = useState(false);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [recoveryScan, setRecoveryScan] = useState<"pending" | "ready" | "failed">(runtime ? "pending" : "ready");
  const recoveryReady = recoveryScan !== "pending";
  const [finderPending, setFinderPending] = useState(false);
  const [finderBatch, setFinderBatch] = useState<string[] | "busy">([]);
  const [tour, setTour] = useState<{ tabId: string; firstRun: boolean } | null>(null);
  const autoTourCheckedRef = useRef(false);
  const [launchReady, setLaunchReady] = useState(!runtime);
  const externalTab = useRef<string | undefined>(undefined);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  const [hubMounted, setHubMounted] = useState(false);
  const [hubVisible, setHubVisible] = useState(false);
  const closeHub = useCallback(() => setHubOpen(false), []);
  const [hub, setHub] = useState<HubState>({ root: null, assets: [], query: "", activity: "idle" });
  const [hubLintDrafts, setHubLintDrafts] = useState(() => new Map<string, HubLintDraft>());
  const hubRequest = useRef(0);
  const hubNavigation = useRef(0);
  const [historyAnchor, setHistoryAnchor] = useState<HTMLElement | null>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const [comparingSlot, setComparingSlot] = useState<HistorySnapshotSlot | null>(null);
  const [colorPrefs, setColorPrefs] = useState(() => {
    try { return readColorPreferences(localStorage.getItem(colorKey)); }
    catch (error) { recordDiagnostic("color.preferencesRead", error, null); return readColorPreferences(null); }
  });
  const savedColors = useRef(colorPrefs);
  useEffect(() => {
    if (savedColors.current === colorPrefs) return;
    try {
      localStorage.setItem(colorKey, JSON.stringify(colorPrefs));
      savedColors.current = colorPrefs;
    } catch { tell(label("颜色偏好无法保存到本机。", "Cannot save local color preferences."), true); }
  }, [colorPrefs]);
  const [stampRequest, setStampRequest] = useState<{
    tabId: string; doc: PixelDocument; editing3D: boolean; channel: EditChannel; tool: Tool;
  } | null>(null);
  const [textStamp, setTextStamp] = useState<(PixelTextRaster & { fg: string; draft: PixelTextDraft }) | null>(null);
  const [macro, setMacro] = useState<{ action: bridge.MacroDef; tabId: string } | null>(null);
  const macroCloseRequest = useRef<(() => void) | null>(null);
  const [macroLibrary, setMacroLibrary] = useState(() => {
    try { return readMacroLibrary(localStorage.getItem(macroKey)); }
    catch (error) { recordDiagnostic("macro.libraryRead", error, null); return readMacroLibrary(null); }
  });
  const groups = useMemo(() => actionGroups(macroLibrary, settings.locale), [macroLibrary, settings.locale]);
  const [recoverySnapshots, publishRecoverySnapshots] = useState<PendingRecovery[]>([]);
  // A Save As or a kept tab can return to Pending during the same quit sequence.
  const pendingRecovery = useRef<PendingRecovery[]>([]);
  function setRecoverySnapshots(update: (rows: PendingRecovery[]) => PendingRecovery[]) {
    pendingRecovery.current = update(pendingRecovery.current);
    publishRecoverySnapshots(pendingRecovery.current);
  }
  const draftsDuringScan = useRef<Set<string> | null>(null);
  const [paintReady, setPaintReady] = useState(false);
  const [nativeDialog, setNativeDialog] = useState(false);
  const nativeDialogRef = useRef(false);
  const [filePrompt, setFilePrompt] = useState<FilePrompt>();
  const noticeTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);
  const view = useRef<ViewActions>(null);
  const timelineHost = useRef<HTMLDivElement>(null);
  const welcomeButton = useRef<HTMLButtonElement>(null);
  const lastPath = useRef<string | null>(null);
  const fileQueues = useRef(new Map<string, FileJob>());
  const writingPaths = useRef(new Set<string>());
  const [filters, setFilters] = useState(() => new Map<string, AbortController>());
  const closeState = useRef<CloseState>({ closing: null, quitting: false, finalizing: false });
  const [finalizing, setFinalizing] = useState(false);
  const recoveryWrites = useRef(new Map<string, number>());
  const [closedTabs, setClosedTabs] = useState<SessionTab[]>([]);
  const [lastSession] = useState(() => {
    try { return runtime ? readSession(localStorage.getItem(SESSION_KEY)) : []; }
    catch (error) { recordDiagnostic("recovery.sessionRead", error, null); return []; }
  });
  const active = state.tabs.find(({ id }) => id === state.activeTabId);
  // Do not recalculate directory suffixes on each brush stroke or frame change.
  const openPathsKey = state.tabs.map(item => item.path ?? item.recovery?.sourcePath).filter(Boolean).join("\0");
  const openFolders = useMemo(() => projectFolders(openPathsKey ? openPathsKey.split("\0") : []), [openPathsKey]);
  const sourceFolders = useMemo(() => projectFolders([
    ...settings.recentFiles.map(file => file.path),
    ...recoverySnapshots.flatMap(row => row.sourcePath ? [row.sourcePath] : []),
    ...(openPathsKey ? openPathsKey.split("\0") : []),
  ]), [settings.recentFiles, recoverySnapshots, openPathsKey]);
  function displayTabName(item: DocTab) {
    const origin = item.recovery?.sourcePath;
    const folder = item.path ? openFolders.get(item.path) : origin && (sourceFolders.get(origin) ?? origin.split(/[\\/]/).at(-2));
    return folder ? (folder === "/" ? folder : folder + "/") + tabTitle(item) : tabTitle(item);
  }
  function tabDescription(item: DocTab) {
    return item.path ?? (item.recovery?.sourcePath
      ? label("恢复副本 · 来源 ", "Recovered copy · Source ") + item.recovery.sourcePath : undefined);
  }
  const tabId = active?.id ?? "";
  const historyPopup = usePopupPresence<string, HTMLElement>(historyAnchor ? tabId : null);
  const closeHistory = useCallback(() => { setHistoryAnchor(null); setComparingSlot(null); }, []);
  const practiceTabId = practice?.tabId === tabId ? tabId : undefined;
  const layoutControls = useWorkspaceLayout(practiceTabId);
  const { layout, adjust, preset, followInspector } = layoutControls;
  // New projects always open in the regular workspace, even when Ctrl+N
  // originates in practice. Its latest preferences may not be saved yet.
  const regularLayout = useRef({ layout, preset, followInspector });
  useLayoutEffect(() => {
    if (!practiceTabId) regularLayout.current = { layout, preset, followInspector };
  }, [practiceTabId, layout, preset, followInspector]);
  const tourOpen = tour?.tabId === tabId;
  const tourModalOpen = Boolean(tourOpen && !tour?.firstRun);
  const sampleRequest = useRef(createRequestSequence());
  useLayoutEffect(() => () => { sampleRequest.current.invalidate(); }, [preset, hubOpen, tourModalOpen, nativeDialog, pendingModal]);
  const owner = pendingModal?.owner;
  // Never render an old form with the newly opened document's callbacks.
  const modal = owner && (owner.id !== tabId || (owner.target && !matchesEditTarget(active, owner.target)))
    ? { kind: "changedTarget" as const, id: owner.id } : pendingModal;
  const stampShelf = usePopupPresence<string, HTMLDialogElement>(modal?.kind === "brushes" ? tabId : null);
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
    error: (error, id) => tell(error, true, { tabId: tab(id) ? id : null, source: "agent" }),
  });
  const drawing = agent.drawings.get(tabId);
  // Undo applies to committed history or a local edit. Discarding an Agent
  // draft is a separate, explicit action in the drawing menu.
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
  const dataChannel = doc?.material3d && materialChannel(doc);
  const materialScalar = dataChannel && ["height", "roughness", "metallic", "ao"].includes(dataChannel);
  const onDataLayer = !!dataChannel && dataChannel !== "base";
  // Sprite insertion clears pbr. Undo can restore a 3D data layer while the pencil defaults to raster editing.
  const spriteChannel = editor?.pbr?.channel ?? "diffuse";
  const editing3D = !!doc?.material3d && (!editor?.spriteLighting || (onDataLayer && spriteChannel === "diffuse"));
  const fallbackLighting = useMemo(() => doc && createPbrLightingView(doc.width, doc.height),
    [doc?.width, doc?.height, tabId]);
  const lightView = editor?.pbr ?? fallbackLighting;
  const showMaterial3D = !!doc?.material3d && !editor?.materialHidden && !active?.splitView.enabled;
  // A relief drag feeds the previews only. Exports and history read the committed document.
  const [reliefDraft, setReliefDraft] = useState<{ doc: PixelDocument; strength: number } | null>(null);
  const reliefSettings = useMemo(() => editing3D && doc?.material3d && reliefDraft?.doc === doc
    ? { ...doc.material3d, strength: reliefDraft.strength } : undefined, [editing3D, doc, reliefDraft]);
  const canvasLayout = useCanvasLayout(active?.splitView, resolveControlBarPosition(settings.controlBarPosition), !!heart && refBoardOpen);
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
    editor?.foldedAt && !editor.renamingLayer ? [editor.foldedAt] : picked.ids, editor?.renamingLayer, doc?.material3d),
  [doc?.layers, doc?.material3d, editor?.layerSearch, editor?.layerFolds, editor?.foldedAt, editor?.renamingLayer, picked.ids]);
  const layerCommands = useMemo(() => layerCommandState(doc, layerList, picked.ids, primaryId),
    [doc, layerList, picked.ids, primaryId]);
  const variant = doc?.paletteVariants.some(({ id }) => id === editor?.variant) ? editor.variant : null;
  const foxPalette = practice?.tabId === tabId ? practice.foxPalette : undefined;
  const readFoxGuide = useMemo(() => foxPalette && active?.doc ? createFoxPracticeGuide(foxPalette, active.doc) : undefined,
    [foxPalette, active?.doc]);
  const foxGuide = readFoxGuide?.(frame);
  const canPreviewFox = !!doc && doc.frames.length > 1;
  const practiceStep = practice?.tabId !== tabId ? undefined
    : heart ? "heart" : !foxGuide?.swatches.some(swatch => swatch.id === variant) ? "scarf"
    : !canPreviewFox || practice.playedSkin === variant ? "export" : "play";
  const practiceVisible = !!practiceStep && !focus;
  const sidebarOpen = practiceStep ? practice?.sidebarOpen ?? (sidebarVisible || practiceStep === "scarf") : sidebarVisible;
  function setSidebarOpen(open: boolean) {
    if (!practiceStep) setSidebarVisible(open);
    else setPractice(current => current?.tabId === tabId ? { ...current, sidebarOpen: open } : current);
  }
  const title = active?.path ? stem(active.path) : doc?.name ?? "PixelPen";
  const currentSync = sync[tabId];
  const hasProfiles = Boolean(doc?.exportProfiles.length);
  const synced = Boolean(active && doc?.exportProfiles.length && doc.exportProfiles.every(profile =>
    currentSync?.revisions[profile.id] === profileSyncKey(doc, profile, active.revision, active.path)));

  // Pass the original failure with error=true. Only ordinary notices are preformatted.
  function tell(input: unknown, error = false, options: NoticeOptions & { whileFloating?: boolean } = {}) {
    // Async work uses its originating tab. A synchronous notice after addDocument belongs to the newly active tab.
    const id = options.tabId === undefined ? (error ? tabId || null : workspace.current.activeTabId) : options.tabId;
    if (id && !tab(id)) return;
    const notice = (text: string) => {
      if (id && id !== workspace.current.activeTabId) return;
      clearTimeout(noticeTimer.current);
      setNotice({ text, tabId: id });
      noticeTimer.current = window.setTimeout(() => setNotice(undefined), 4000);
    };
    if (options.whileFloating) {
      // Keep one explanation with the pending edit. Moving, committing or cancelling it clears the hint.
      const inline = (text: string) => {
        if (id === workspace.current.activeTabId) setFloatState(last => last && last.hint !== text ? { ...last, hint: text } : last);
      };
      if (error) reportError(input, { ...options, tabId: id, scope: "inline", inline });
      else inline(typeof input === "string" ? input : errorMessage(input));
      return;
    }
    if (error) {
      reportError(input, { ...options, tabId: id, scope: "status", notice, issue: next => {
        setNotice(previous => previous?.tabId === id ? undefined : previous);
        setIssues(old => reportIssue(old, next));
      } });
      return;
    }
    notice(typeof input === "string" ? input : errorMessage(input));
  }
  const fail = (error: unknown) => tell(error, true);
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

  function mergePendingSettings(before: Settings, next: Settings, stored: Settings): Result<Settings> {
    // Compare the unmodified disk snapshot, but apply edits to the migrated preferences.
    const settings = tryNormalizedSettings(stored);
    if (!settings.ok) return settings;
    return { ok: true, value: mergeSettings(before, next, settings.value, pendingRecentEdits.current) };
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
        const saved = await trySaveSettingsChanges(savedSettings.current, next, bridge.saveSettings, mergePendingSettings);
        if (!saved.ok) return finish(errorMessage(saved.error));
        savedSettings.current = saved.value;
        return finish();
      }).catch(error => finish(errorMessage(error)));
    } else {
      try {
        if (recentEdit) pendingRecentEdits.current.push(recentEdit);
        const latest = JSON.parse(localStorage.getItem("pixelpen.settings") ?? "{}");
        const merged = mergePendingSettings(savedSettings.current.local, next, latest);
        if (!merged.ok) { finish(errorMessage(merged.error)); return; }
        const stored = merged.value;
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
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        setHubMounted(false);
        return;
      }
      // Unmount the drawer after its close transition finishes so closed hubs do not linger in DOM.
      const timer = window.setTimeout(() => setHubMounted(false), 220);
      return () => window.clearTimeout(timer);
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
    // A visit to another tab invalidates a pending sample even if we return
    // to the same tab or the empty home screen before the read finishes.
    if (next.activeTabId !== workspace.current.activeTabId) sampleRequest.current.invalidate();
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
      // Browsing layers or another inspector page must not redirect the next stroke.
      if (patch.inspector) next.inspectMap = false;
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
        const previewLoop = retainPreviewLoop(old.doc.frames, next.frames, view.previewLoop);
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
          key === next.material3d?.layers.base || next.layers.some(layer => layer.id === key && layer.kind === "group")));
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
        return { ...previous, [id]: { ...view, symmetry: centeredSymmetry(view.symmetry) } };
      });
    }
  }

  function allowModelChange(item: DocTab, after: PixelDocument, onError?: (message: string) => void) {
    if (!wouldDiscardUV(views[item.id]?.materialSession, item.doc, after)) return true;
    const message = label("请先保存已修改 UV 的 GLB 副本。", "Save a GLB copy with the edited UVs first.");
    if (onError) onError(message);
    else tell(message, true, { tabId: item.id });
    return false;
  }

  function editDocument(apply: (doc: PixelDocument) => PixelDocument | Result<PixelDocument>, id = tabId, title?: string,
    beforeUpdate?: (next: PixelDocument) => void, onError?: (message: string) => void) {
    const item = tab(id);
    if (!item) return false;
    try {
      const before = currentDoc(item);
      const applied = apply(before);
      if ("ok" in applied && !applied.ok) {
        if (onError) onError(errorMessage(applied.error));
        else tell(applied.error, true, { tabId: id });
        return false;
      }
      const after = "ok" in applied ? applied.value : applied;
      if (after === before) return true;
      if (!allowModelChange(item, after, onError)) return false;
      const size = checkEditorSize(after);
      const budget = size.ok ? tryProjectBudget(after, item) : size;
      if (!budget.ok) {
        if (onError) onError(errorMessage(budget.error));
        else tell(budget.error, true, { tabId: id });
        return false;
      }
      const command = documentDiff(before, after);
      if (!command) return true;
      beforeUpdate?.(after);
      updateDocument(id, after, item.history.record(command, { label: title }));
      return true;
    } catch (error) {
      if (onError) onError(errorMessage(error));
      else tell(error, true, { tabId: id });
      return false;
    }
  }

  function historyStep(redo: boolean) {
    // The first stroke is already cancellable before its first animation frame publishes a draft.
    if (agent.current(tabId) || !(redo ? canRedo : canUndo || manualEditPending(tabId))) return;
    const transforming = !!floatRef.current;
    const cancelled = view.current?.cancel("history");
    setFloat(null);
    if (transforming || cancelled) { view.current?.focus(); return; }
    const item = tab();
    if (!item) return;
    const before = currentDoc(item);
    let result;
    try {
      result = redo ? item.history.redo(before) : item.history.undo(before);
    } catch (error) {
      fail(error);
      return;
    }
    if (result.doc !== before && allowModelChange(item, result.doc)) {
      patchEditor({ solo: null }, item.id);
      updateDocument(item.id, result.doc, result.history);
    }
    // Local undo must not dismiss the stamp shelf or move timeline shortcuts to the canvas.
    if (modalRef.current?.kind !== "brushes" && !timelineHost.current?.contains(document.activeElement)) view.current?.focus();
  }

  function toggleHistory() {
    if (!historyButton.current || historyButton.current.disabled) return;
    setMenu(null);
    if (!historyAnchor && !settle()) return;
    setComparingSlot(null);
    setHistoryAnchor(historyAnchor ? null : historyButton.current);
  }

  function jumpHistory(index: number) {
    // A float or Agent job can start before the open panel renders the new state.
    if (floatRef.current || agent.current(tabId) || workspace.current.activeTabId !== tabId) return;
    view.current?.cancel();
    setPlaying(false);
    setComparingSlot(null);
    const item = tab();
    if (!item) return;
    const doc = currentDoc(item);
    let result;
    try {
      const jumped = item.history.tryJumpToHistory(doc, index);
      if (!jumped.ok) { fail(jumped.error); return; }
      result = jumped.value;
    } catch (error) {
      fail(error);
      return;
    }
    if (result.history !== item.history && allowModelChange(item, result.doc)) {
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
    // Matrix cells also supply a layer ID when only the frame changes. Keep the
    // current sprite channel, just as frame headers and keyboard navigation do.
    const owner = layerId === undefined ? undefined : tab(id);
    if (owner?.doc.material3d && layerId && owner.doc.layers[owner.activeLayer]?.id !== layerId) {
      const source = materialChannel(owner.doc, layerId);
      if (source && (views[id]?.spriteLighting || owner.doc.layers.find(l => l.id === layerId)?.visible === false)) {
        selectMaterialSource(source, id);
      }
    }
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
    if (action === "delete" && commands.materialProtected) {
      tell(t("layer.materialDelete"));
      return;
    }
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
      const outcome = tryApplyLayerAction(base, ids, action, label("图层组", "Group"), discardHidden);
      if (!outcome.ok) return outcome;
      const result = outcome.value;
      changed = { ids: result.ids, anchor: result.doc.layers[result.doc.activeLayer].id };
      return result.doc;
    }, tabId, titles[action]);
    if (ok && changed) patchEditor({ layerSelection: changed });
  }

  function pickLayerAt(point: Point) {
    if (!spriteDoc || workspace.current.activeTabId !== tabId) return;
    if (floatRef.current || view.current?.pendingInput?.()) {
      setLayerPick(label("请先完成当前操作", "Finish the current edit first"));
      return;
    }
    if (editChannel !== "diffuse" || normalTrial.active) {
      setLayerPick(label("请切回基础色", "Switch to base color first"));
      return;
    }
    const hit = pickPaintLayer(spriteDoc, point, variant);
    setLayerPick(hit ? hit.name : label("此处没有可选图层", "No selectable layer here"));
    if (hit) selectLayer(hit.id);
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
    editDocument((base) => tryMovePixels(base, ids, moveFrames, delta), tabId, label("移动图层", "Move layers"));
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
  const menuIsCurrent = () => menu?.ownerId === workspace.current.activeTabId;
  const showMenu: OpenMenu = (anchor, items, source = "control") => {
    const ownerId = state.activeTabId;
    if (ownerId !== workspace.current.activeTabId) return;
    if (anchor instanceof HTMLElement) {
      const align = anchor.closest('.controls[data-dock="right"]') ? "right" : undefined;
      setMenu({ anchor, align, items, source, ownerId });
    } else setMenu({ ...anchor, items, source, ownerId });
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
    setLayerPick(null);
    committedStroke.current = null;
    precedingPreview.current = null;
    return true;
  }
  function switchDocument(id: string) {
    dismissHome();
    if (!resetActiveTools()) return false;
    updateWorkspace((previous) => switchTab(previous, id));
    return true;
  }
  function addDocument(doc: PixelDocument, path: string | null, dirty: boolean, requestedId?: string, diskVersion?: string,
    restored?: RecoverySnapshot, background = false): Result<string> {
    const size = checkEditorSize(doc);
    if (!size.ok) return size;
    if (!background && !resetActiveTools()) return { ok: false, error: new AppError("EDIT_REJECTED",
      label("请先处理未提交的浮动选区。", "Resolve the floating selection before opening a project.")) };
    if (!background) dismissHome();
    // The leased archive keeps its own ID. Saving this copy must never let a later
    // edit, ordinary close or recovery cleanup reuse the archive's storage key.
    const id = !restored && requestedId ? requestedId : crypto.randomUUID();
    const recovery = restored && { sourcePath: restored.sourcePath, archive: requestedId === restored.docId ? restored : undefined };
    const existingNames = workspace.current.tabs
      .filter((item) => item.id !== id)
      .map(tabTitle);
    const uniqueName = path ? doc.name : uniqueDocumentName(doc.name, existingNames);
    const finalDoc = uniqueName === doc.name ? doc : { ...doc, name: uniqueName };
    setViews((previous) => ({ ...previous, [id]: initialView(finalDoc) }));
    updateWorkspace((previous) => openTab(previous, { id, doc: finalDoc, path, diskVersion, dirty, recovery, background }));
    if (recovery?.archive) recoveryWrites.current.set(id, 0); // Opening alone must not rotate away an older version.
    return { ok: true, value: id };
  }

  function openCreatedCopy(doc: PixelDocument) {
    const result = addDocument(doc, null, true);
    if (!result.ok) { fail(result.error); return; }
    return result.value;
  }

  function addNewCanvas(doc: PixelDocument) {
    const id = openCreatedCopy(doc);
    if (!id) return;
    const regular = regularLayout.current;
    if (doc.frames.length === 1 && !regular.layout.collapseTimeline && regular.preset !== "animation") {
      patchEditor({ timelineMode: "auto" }, id);
    }
    return id;
  }

  function rememberColor(value: string) {
    setColorPrefs((old) => old.recent[0] === value ? old : { ...old, recent: pushRecentColor(old.recent, value) });
  }
  function pickColor(value: string, secondary: boolean, remember = true) {
    const picked = tryParseColor(value);
    if (picked === undefined) { tell(label("颜色无效。", "Invalid color."), true); return; }
    const pbr = editor?.pbr;
    if (!secondary && doc?.material3d && materialChannel(doc) === "normal" && (!pbr || pbr.channel === "diffuse")) {
      const rgb = picked;
      patchEditor({ materialNormal: (rgb & 255) === 0 ? FLAT_NORMAL_COLOR : formatColor(rgb).slice(0, 7), normalBrush: "direction" });
      return;
    }
    if (pbr && !secondary && pbr.channel !== "diffuse") {
      if (pbr.channel === "specular") {
        tell(label("请在高光通道选择材质预设。", "Choose a material preset in the Specular channel."));
        return;
      }
      const rgba = picked;
      const rgb = formatColor(rgba).slice(0, 7);
      patchEditor({ ...(pbr.channel === "normal" && { normalBrush: "direction" as const }), pbr: pbr.channel === "emission"
        ? { ...pbr, emissionColor: rgb, emissionStrength: (rgba & 255) / 255 }
        : { ...pbr, normalColor: (rgba & 255) === 0 ? FLAT_NORMAL_COLOR : rgb } });
    } else {
      const hex = formatColor(picked);
      if (secondary) setBg(hex); else setFg(hex);
      if (remember) rememberColor(hex);
    }
  }

  // ToolRail reads these during render. Keep their identities stable until the displayed modes or keys change.
  const hasStamp = Boolean(stamp);
  const modeFor = useCallback((family: ToolFamily): Tool => {
    if (toolFamily(tool) === family) return tool;
    const mode = rememberedTools[family] ?? family;
    return mode === "stamp" && !hasStamp ? family : mode;
  }, [tool, rememberedTools, hasStamp]);

  const toolForShortcut = useCallback((next: Tool): Tool => {
    const family = toolFamily(next);
    if (next !== family) return next;
    return family === toolFamily(tool) ? cycleTool(tool, hasStamp) : modeFor(family);
  }, [tool, hasStamp, modeFor]);

  // A family key can target a remembered mode or cycle to the next one.
  // Named modes remain direct selections, including their own explicit bindings.
  const toolShortcut = useCallback((id: ShortcutId) => {
    if (!id.startsWith("tool.")) return shortcut(id);
    const mode = id.slice(5) as Tool;
    const family = toolFamily(mode);
    return [toolForShortcut(family) === mode && shortcut(`tool.${family}`), mode !== family && shortcut(id)]
      .filter(Boolean).join(" / ");
  }, [toolForShortcut, shortcut]);

  function pickTool(next: Tool, selectedOnly = false, options?: { focus?: boolean; holdEraser?: boolean }) {
    if (next === "move") setMoveSelectedOnly(selectedOnly);
    // Remember the mode we leave, including a tool restored from startup settings.
    const family = toolFamily(tool);
    if (family !== toolFamily(next)) {
      setRememberedTools((old) => (old[family] ?? family) === tool ? old : { ...old, [family]: tool });
    }
    // Reselecting the underlying tool must also end a stamp drag before its pointerup.
    if (next !== tool || floatRef.current || takingStamp) {
      view.current?.settle("tool");
      if (!dropFloat()) return;
      if (takingStamp) setStampRequest(null);
      setNotice(undefined);
    }
    // Even reselecting the same tool supersedes a held eraser shortcut.
    const choiceId = ++toolChoiceId.current;
    if (options?.holdEraser) setEraserHold({ tabId, heart: !!heart });
    else {
      setEraserHold(null);
      if (next === "metadata" || selectedTool === "metadata") setAnnotationOwner(next === "metadata" ? workspace.current.activeTabId : null);
      setTool(next);
    }
    // A keyboard shortcut or the tool rail can also start the fill step.
    if (heart && next === "fill" && heartGuide?.state === "closed" && fg === HEART_INK.pencil) setFg(HEART_INK.fill);
    if (!options?.holdEraser && !heart && settingsLoaded && settingsRef.current.lastTool !== next) {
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
  function brushSizeKey() {
    return doc && !takingStamp && !floatRef.current ? context.size : null;
  }
  function stepBrush(delta: number) {
    const key = brushSizeKey();
    if (!key) return;
    setBrushLibrary((old) => changeToolBrush(old, tool, {
      [key]: Math.max(key === "sprayRadius" ? 2 : 1, Math.min(32, (old.tools[tool] ?? defaultBrushForTool(tool))[key] + delta)),
    }));
  }
  function setSelection(value: SelectionMask, id = tabId) {
    patchTab(id, (item) => item.selection === value ? item : { ...item, selection: value });
  }
  function swapColors() {
    if ((editor?.pbr && editor.pbr.channel !== "diffuse") || materialScalar || dataChannel === "normal") {
      tell(label("请切回基础色再交换前景色与背景色。", "Switch to Base color to swap foreground and background."));
      return;
    }
    setFg(bg); setBg(fg);
  }

  const blank = useMemo(() => blankPixels(doc?.width ?? 1, doc?.height ?? 1), [doc?.width, doc?.height]);
  const paintChannel = editing3D ? "diffuse" : spriteChannel;
  const editChannel: EditChannel = editing3D && dataChannel && dataChannel !== "base" ? dataChannel : paintChannel;
  const takingStamp = !!stampRequest && stampRequest.tabId === tabId && stampRequest.doc === doc &&
    stampRequest.editing3D === editing3D && stampRequest.channel === editChannel && stampRequest.tool === tool &&
    !floating && !modal && !playing && !selection;
  useEffect(() => {
    if (stampRequest && !takingStamp) setStampRequest(null);
  }, [stampRequest, takingStamp]);
  const canLight = !!doc && canPreviewLighting(doc.width, doc.height);
  const inspectorTab = editor ? inspectorPage(editor, layoutControls.followInspector && !layout.maximize && !editor.renamingLayer,
    tool === "metadata" && annotationOwner === tabId, doc?.layers[layer].kind === "tilemap" && paintChannel === "diffuse") : "paint";
  // A purple normal map (or a solid scalar layer) must never become the sprite's
  // reference, alpha silhouette or light input. This view stays out of history.
  const spriteBase = useMemo(() => {
    const source = active?.doc;
    if (editing3D || !source?.material3d) return;
    // The tab can move between layers/frames without a document revision.
    // Keep this view stable across playback, but follow the tab's layer.
    const selected = layer === source.activeLayer ? source : { ...source, activeLayer: layer };
    const projected = spriteBaseView(selected);
    return projected === selected ? undefined : projected;
  }, [editing3D, layer, active?.doc]);
  const spriteDoc = useMemo(() => spriteBase ? { ...spriteBase, activeFrame: frame } : doc, [spriteBase, frame, doc]);
  // "Other formats" can open while the canvas shows a 3D data layer. Match
  // profile sync and keep the same source through preview and publication.
  const spriteExportDoc = useMemo(() => modal?.kind === "export" && doc ? spriteBaseView(doc) : null, [modal?.kind, doc]);
  const normalTrial = useNormalTrial(tabId, active?.revision, spriteDoc, canLight && paintChannel === "normal" && inspectorTab === "light"
    && !drawing && !playing && !floating && !draft && !documentDraft && !focus && sidebarOpen
    ? editor?.pbr?.generation : undefined);
  const lighting = canLight && (!!editor?.pbr?.previewLighting || normalTrial.active);
  const emptySpriteNormal = !!doc && !editing3D && editChannel === "normal" && !doc.normalMap.cels[doc.frames[frame].id];
  const pausedNormal = !editing3D && editChannel === "normal" && !!doc && !materialChannelEnabled(doc, "normal");
  // Disabling the track restores the artwork (including after Undo). Explicit
  // inspection is local to this revision and never enables the stored map.
  const materialDisplay: MaterialDisplay = lighting ? "lit" : editChannel !== "normal" ? "channel"
    : editing3D ? editor?.surfaceDisplay ?? "channel"
    : pausedNormal && editor?.inspectPausedNormalsAt !== active?.revision ? "base"
    : editor?.materialDisplay ?? (emptySpriteNormal ? "overlay" : "channel");
  const activeLayer = doc?.layers[layer];
  const mapTiles: TilemapPaletteView | null = useMemo(() => editor && paintChannel === "diffuse" && activeLayer?.kind === "tilemap"
    ? activeLayer.tilesetId === editor.tiles.tilesetId ? editor.tiles : { ...editor.tiles, stamp: null, mode: "stamp" }
    : null, [editor, paintChannel, activeLayer]);
  const rightClickAction = resolveRightClickAction(settings.rightClickAction);
  const context = useMemo(() => toolContext(tool, brush, !!floating, mapTiles, rightClickAction),
    [tool, brush, floating, mapTiles, rightClickAction]);
  const eraserBrush = brushLibrary.tools.eraser ?? initialBrush;
  const stampSettings = brushLibrary.tools.stamp ?? initialBrush;
  const target = useMemo(() => doc && !normalTrial.active ? paintTargetFor(doc, paintChannel, blank) : null,
    [doc, paintChannel, blank, normalTrial.active]);
  const transformTitle = !doc || selection || floating ? label("自由变换", "Free transform")
    : paintChannel === "diffuse" ? label("自由变换 · 整层", "Free transform · Entire layer")
    : label("自由变换 · 整个通道", "Free transform · Entire channel");
  const transformBlocked = normalTrial.active ? label("请先关闭轮廓试照。", "Turn off the silhouette preview first.")
    : !target ? label("请选择可见且未锁定的像素图层。", "Select a visible, unlocked raster layer.")
    : target.alphaLock ? label("请先关闭当前图层或关联图层的 Alpha Lock。", "Disable Alpha Lock on the current or linked layer first.")
    : selection && !selection.bounds.w ? label("选区为空，请重新选择或取消选区。", "Selection is empty. Select pixels or deselect.")
    : null;
  // A silhouette trial has no writable channel. The same identity check guards
  // immediate edits and clipboard operations that finish after a preview starts.
  const currentChannel = useRef<typeof paintChannel | null>(paintChannel);
  useLayoutEffect(() => {
    currentChannel.current = normalTrial.active ? null : paintChannel;
  }, [paintChannel, normalTrial.active]);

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
      if (!celId || !exclusiveMaterialCel(doc, channel, frameId, celId)) {
        return editDocument((doc) => tryWriteMaterialCel(doc, channel, frameId, pixels), id, toolName(tool), undefined, onBlocked);
      }
    }
    if (celId) {
      const command = captureCelPatch(doc, celId, dirty, target.pixels, pixels);
      if (!command) return true;
      // Older projects can link different material channels. Redirect the edited
      // channel and commit its pixels in one undo step, only for a real change.
      const split = doc.material3d && layerId !== null && splitMaterialSelection(doc, layerId, celId);
      if (split) {
        const committed = editDocument(doc => ({ ...doc, frames: split.frames,
          celStore: new Map(doc.celStore).set(split.celId, pixels) }), id, toolName(tool), undefined, onBlocked);
        if (!committed) return false;
      } else {
        const result = item.history.execute(doc, command, { label: toolName(tool) });
        if (layerId !== null) rememberComposite(result.doc);
        updateDocument(id, result.doc, result.history);
      }
    } else if (layerId !== null) {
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

  function activateMaterialLayer(key: Material3DChannel, id: string, title: string) {
    if (!agent.current(id)) return editDocument(prev => activateSource(prev, key), id, title);
    // Revealing a source edits layer visibility and invalidates the Agent's
    // revision. Navigate only the tab view. Hidden sources stay read-only.
    const owner = tab(id);
    const layerId = owner?.doc.material3d?.layers[key];
    const index = owner?.doc.layers.findIndex(layer => layer.id === layerId && layer.kind === "raster") ?? -1;
    if (index < 0) return false;
    patchTab(id, item => item.activeLayer === index ? item : { ...item, activeLayer: index });
    return true;
  }

  function selectMaterialSource(key: Material3DChannel, id = tabId) {
    if (id === tabId && workspace.current.activeTabId === id) {
      if (!settle()) return;
      setPlaying(false);
    }
    if (activateMaterialLayer(key, id, label("切换材质通道", "Switch material channel"))) {
      const previous = views[id]?.pbr;
      patchEditor({ spriteLighting: false, layerSelection: undefined, foldedAt: null, solo: null,
        pbr: previous ? { ...previous, channel: "diffuse", previewLighting: false } : null }, id);
    }
  }

  function setNormalSource(source: "height" | "paint") {
    if (!doc?.material3d || !settle()) return;
    setPlaying(false);
    editDocument(current => trySetMaterialNormalSource(current, source), tabId,
      label("切换法线来源", "Change normal source"));
  }

  async function copyHeightNormals(scope: "frame" | "selection") {
    if (!doc?.material3d || !active || !settle()) return;
    setPlaying(false);
    const owner = tab();
    if (!owner || owner.id !== tabId || agent.current(tabId)) return;
    const before = currentDoc(owner), clip = scope === "selection" ? owner.selection : undefined;
    if (scope === "selection" && !clip?.bounds.w) {
      tell(label("请先选中要更新的像素。", "Select pixels to update first.")); return;
    }
    const prepared = tryCopyHeightToPaintedNormal(before, clip ?? undefined);
    if (!prepared.ok) { fail(prepared.error); return; }
    const painted = tryHasPaintedNormal(before, clip ?? undefined);
    if (!painted.ok) { fail(painted.error); return; }
    const switchSource = !clip && before.material3d?.normalSource === "height";
    if (painted.value || (switchSource && before.frames.length > 1)) {
      const message = clip ? label("用高度图重建选区内的手绘法线？只替换本帧，法线来源不变。",
        "Replace the selected painted normals using the height map? Only this frame changes. The normal source stays the same.")
        : switchSource ? label("用高度图重建本帧的手绘法线，并将所有帧的输出切换为手绘？",
          "Replace this frame’s painted normals using the height map and use painted normals for all frames?")
        : label("用高度生成的法线替换当前帧的手绘法线？",
          "Replace the current frame’s painted normals with normals from height?");
      const approved = runtime ? await confirmDialog(message, { kind: "warning",
        okLabel: clip ? label("替换选区", "Replace selection") : label("替换本帧", "Replace frame"),
        cancelLabel: label("取消", "Cancel") }) : window.confirm(message);
      if (!approved) return;
    }
    if (tab()?.doc !== owner.doc || !matchesEditTarget(tab(), owner) || manualEditPending(tabId) || agent.current(tabId)) {
      tell(label("编辑目标已变化，请重试。", "The edit target changed. Try again."), false, { tabId });
      return;
    }
    // Switching the layer, copying pixels and choosing the export source share one undo step.
    if (editDocument(() => prepared.value, tabId, clip ? label("更新选区法线", "Update selected normals")
      : label("从高度生成手绘法线", "Copy height normals to the painted layer"))) {
      patchEditor({ layerSelection: undefined, foldedAt: null, solo: null, normalBrush: "direction", surfaceDisplay: "channel",
        pbr: lightView && { ...lightView, channel: "diffuse", previewLighting: false } });
      if (tool !== "brush") pickTool("pencil");
    }
  }

  function paintOnSurface(points: { x: number; y: number }[], breaks: readonly number[]) {
    if (!active || !matchesEditTarget(tab(), active)) return;
    if (!editing3D || !doc?.material3d || !target || !target.layerId || !points.length || floating || playing ||
        currentChannel.current !== "diffuse") {
      tell(label("请先选中可编辑的材质图层。", "Select an editable material layer first.")); return;
    }
    // A transparent stamp would replace RGB with black while Alpha Lock preserves opacity.
    if (tool === "eraser" && target.alphaLock) return;
    const edit = editChannel === "normal" && tool !== "eraser"
      ? stampNormalSurface(target.pixels, doc.width, doc.height, points, {
        mode: editor?.normalBrush ?? "direction", breaks,
        atlasTileSize: doc.material3d.atlas ? doc.material3d.tileSize : undefined,
        direction: brushFg, alphaLock: !!target.alphaLock, selection: selection ?? undefined,
      })
      : surfaceStroke(doc, target.pixels, points, tool === "eraser" ? [0, 0, 0, 0] : unpackRgba(parseColor(brushFg)),
        !!target.alphaLock, selection, editChannel === "diffuse" && (tool === "brush" || tool === "eraser")
          ? { tool, brush } : undefined);
    if (edit.dirty) {
      agent.interrupt(tabId);
      commitPaint(target, edit.pixels, tabId, edit.dirty, brushFg);
    }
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
    const normalInvertY = targetNormalInvertY(doc, edit.target);
    const b = image.bounds;
    if (action === "link") {
      setFloat({ ...edit, aspect: aspect ? undefined : b.w / b.h });
    } else if (typeof action === "object") {
      if ("align" in action) {
        const delta = alignmentDelta(b, action.align, doc.width, doc.height);
        setFloat({ ...edit, image: translateFloating(image, delta.x, delta.y) });
      } else {
        const { field, value } = action;
        if (field === "x" || field === "y") {
          setFloat({ ...edit, image: translateFloating(image, field === "x" ? value - b.x : 0, field === "y" ? value - b.y : 0) });
        } else {
          const next = tryScaleFloating(image, resizeBounds(b, "se", { x: field === "w" ? value - b.w : 0, y: field === "h" ? value - b.h : 0 }, aspect));
          if (!next.ok) { fail(next.error); return; }
          setFloat({ ...edit, image: next.value });
        }
        return;
      }
    } else if (action === "cw" || action === "ccw") {
      const next = tryRotateFloatingQuarter(image, action === "cw" ? 1 : -1, normalInvertY);
      if (!next.ok) { fail(next.error); return; }
      setFloat({ ...edit, image: next.value, aspect: aspect && 1 / aspect });
    } else if (action === "x" || action === "y") {
      const next = tryFlipFloating(image, action === "x" ? "horizontal" : "vertical", normalInvertY);
      if (!next.ok) { fail(next.error); return; }
      setFloat({ ...edit, image: next.value });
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

  function enqueueFile<T>(id: string, execute: () => Promise<T>, saveAs?: SaveAsTarget, liveWrite = false, write?: FileJob["write"]) {
    if (closeState.current.finalizing || !tab(id)) {
      return Promise.reject<T>(new AppError("BUSY", label("工程正在关闭或已关闭。", "The project is closing or has closed.")));
    }
    return queueFile(fileQueues.current, id, execute, saveAs, liveWrite, write);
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

  function setSyncRunning(id: string, running: boolean) {
    if (!tab(id)) return;
    setSync(previous => previous[id]?.running === running ? previous
      : { ...previous, [id]: { revisions: previous[id]?.revisions ?? {}, running } });
  }

  const profiles = createProfileSync({
    enqueueFile, tab, bridge, currentDoc, errorMessage, label, recordSync, setRunning: setSyncRunning,
    drawing: id => !!agent.current(id),
    syncNative: (doc, path, headers) => bridge.syncAllProfiles(doc, path ?? undefined, headers),
    onSynced(latest, path, automatic, results) {
      const tabId = latest.id;
      if (results.every(result => result.success)) {
        tell((automatic && isTabDirty(latest) ? savedLabel(latest) : label("已同步 · ", "Synced · ")) + syncDescription(results), false, { tabId });
      } else if (automatic && path && isTabDirty(latest)) {
        tell(savedLabel(latest) + basename(path), false, { tabId });
      } else setNotice(previous => previous?.tabId === tabId ? undefined : previous);
    },
  });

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
    const token = (syncAttemptRef.current.get(item.id) ?? 0) + 1;
    syncAttemptRef.current.set(item.id, token);
    void profiles.syncProfiles(item, profileId, retry).then(result => {
      if (result.ok) return;
      if (syncAttemptRef.current.get(item.id) === token) setSyncRunning(item.id, false);
      if (!retry?.batchPeers?.length) return tell(result.error, true, { tabId: item.id });
      const profile = item.doc.exportProfiles.find(p => p.id === profileId);
      setNotice(previous => previous?.tabId === item.id ? undefined : previous);
      reportError(result.error, { scope: "inline", source: "sync", tabId: item.id, inline: text =>
        setIssues(previous => previous.map(issue => issue === retry
          ? { ...issue, text, profileName: profile?.name, outputDir: profile?.outputDir } : issue)) });
    });
  }

  const recovery = createRecovery({
    workspace, recoveryWrites, closeState, tab, label, bridge, tell, resolveIssues, currentDoc, patchTab, setRecoverySnapshots, runtime,
    rememberSession: () => { if (recoveryReady) rememberSession(); },
  });
  const { clearRecovery, saveTabRecovery, refreshRecovery, returnToPending, recoveryTick } = recovery;

  function flagConflict(id: string, path: string) {
    const item = tab(id);
    if (!item?.path || pathKey(item.path) !== pathKey(path) || item.diskConflict) return;
    setNotice(previous => previous?.tabId === id ? undefined : previous);
    patchTab(id, (value) => ({ ...value, diskConflict: true }));
    setShowConflicts(true);
  }

  function openSaves(focusId?: string) {
    if (!runtime) return;
    showModal({ kind: "saves", focusId, review: !!focusId && !!tab(focusId)?.diskConflict });
  }

  // A save can finish after the user has started editing another dialog.
  useEffect(() => {
    if (!pendingSaveReview || pendingModal || modalRef.current || nativeDialog || nativeDialogRef.current
      || macro || paletteOpen || finalizing) return;
    setPendingSaveReview(undefined);
    if (tab(pendingSaveReview)?.diskConflict && !closeState.current.closing && !closeState.current.quitting) {
      openSaves(pendingSaveReview);
    }
  }, [pendingSaveReview, pendingModal, nativeDialog, macro, paletteOpen, finalizing]);

  function checkWritePath(path: string, owner?: string): Result<string> {
    const key = pathKey(path);
    if (writingPaths.current.has(key)) {
      return { ok: false, error: new AppError("OPERATION_CONFLICT", label("该文件正在保存，请稍后重试。", "This file is being saved. Try again shortly.")) };
    }
    if (workspace.current.tabs.some(other => other.id !== owner && other.path && pathKey(other.path) === key)) {
      return { ok: false, error: new AppError("INVALID_INPUT", label("该文件已在标签中打开，请另选文件。", "This file is already open. Choose a different file.")) };
    }
    return { ok: true, value: key };
  }

  // Keep Save Manager, close confirmation and multi-file import in their current flow.
  async function reviewFile(review: FileReview): Promise<FileChoice> {
    return await choose(() => new Promise<FileChoice>(resolve => {
      setFilePrompt({ review, answer(choice) {
        setFilePrompt(undefined);
        resolve(choice);
      } });
    })) ?? "cancel";
  }

  function chooseUpgradeCopy(path: string, request: SaveRequest, owner?: string) {
    return chooseProjectTarget(stem(path) + "-v2", label("另存 PXP v2 副本", "Save a PXP v2 copy"), path, request, owner, true);
  }

  function chooseProjectTarget(name: string, title: string, previous: string | null, request: SaveRequest, owner?: string, newOnly = false) {
    return choose<Result<bridge.SaveTarget> | undefined>(async () => {
      const choice = await chooseSave(name, PROJECT_EXTENSION, title, previous);
      if (!choice.ok) return choice;
      const selected = choice.value;
      if (!selected) return;
      request.path = selected;
      // Capture before encoding. Even a file created just after the picker closed
      // needs an explicit confirmation for this particular disk version.
      const target = await bridge.inspectProjectTarget(selected);
      const checked = checkWritePath(target.path, owner);
      if (!checked.ok) return checked;
      const key = checked.value;
      if (newOnly && target.diskVersion !== bridge.FILE_MISSING) {
        return { ok: false, error: new AppError("INVALID_INPUT",
          label("请为副本选择新文件名，保留原件。", "Choose a new filename for the copy to keep the original.")) };
      }
      const origin = owner && tab(owner)?.recovery?.sourcePath;
      if (origin && (pathKey(origin) === key || pathKey(origin) === pathKey(selected))) {
        return { ok: false, error: new AppError("INVALID_INPUT",
          label("恢复副本不能覆盖来源工程，请另选文件。", "Choose another file. A recovered copy cannot overwrite its source.")) };
      }
      const source = owner && tab(owner)?.path;
      if ((!source || pathKey(source) !== key) && target.diskVersion !== bridge.FILE_MISSING
        && !await confirmDialog(label("确认替换现有工程？\n", "Replace the existing project?\n") + target.path,
          { title: label("另存为", "Save As"), kind: "warning" })) return;
      return { ok: true, value: target };
    });
  }

  function savedLabel(latest?: DocTab) {
    return latest && isTabDirty(latest)
      ? label("已保存较早版本，仍有未保存的更改 · ", "Earlier version saved. New changes are unsaved · ")
      : label("已保存 · ", "Saved · ");
  }

  // A manual save during a stream captures exactly what is on screen at the
  // shortcut. The dialog must not block new strokes or change the target path.
  async function saveDrawingCopy(item: DocTab, job: StreamDrawing, request: SaveRequest): Promise<Result<boolean>> {
    const visible = agent.displayedDraft(job) ?? currentDoc(item);
    const name = (item.path ? stem(item.path) : item.doc.name) + label(" · 作画进度", " · Progress");
    const target = await chooseProjectTarget(name, label("保存当前作画进度副本", "Save drawing progress as a copy"),
      item.path ?? lastPath.current, request);
    if (!target) return { ok: true, value: false };
    if (!target.ok) return target;
    const copy = await saveWithReview({
      label, writingPaths: writingPaths.current, check: checkWritePath, current: () => !closeState.current.finalizing,
      persist: bridge.saveProject, reviewUpgrade: (path, reasons) => reviewFile({ kind: "upgrade", path, reasons }),
      chooseCopy: (path, request) => chooseUpgradeCopy(path, request),
    }, request, null, pointCopy(visible, "", item.path), target.value.path, target.value.diskVersion);
    if (!copy.ok) return copy;
    if (!copy.value) return { ok: true, value: false };
    const { path } = copy.value;
    rememberPath(path);
    tell(label("已保存作画进度副本 · ", "Saved a copy of drawing progress · ") + basename(path), false, { tabId: item.id });
    return { ok: true, value: true };
  }

  async function saveDocument(id: string, as = false, path?: string): Promise<boolean> {
    const item = tab(id);
    const job = agent.current(id);
    if (item && job?.kind === "stream") {
      const request: SaveRequest = { as: true };
      let copy: Result<boolean>;
      try { copy = await saveDrawingCopy(item, job, request); }
      catch (error) { copy = { ok: false, error: toAppError(error, "IO") }; }
      if (copy.ok) return copy.value;
      const { error } = copy;
      if (error.kind === "cancelled") return false;
      // The stream may have ended and its tab closed during the write. A normal
      // save retry would write the project, not the captured drawing progress.
      const owner = tab(id) ? id : null;
      const title = label("作画进度副本未保存", "Drawing progress copy was not saved")
        + (request.path ? " · " + basename(request.path) : "");
      const issue = (next: StatusIssue) => {
        setNotice(previous => previous?.tabId === owner ? undefined : previous);
        setIssues(old => reportIssue(old, { ...next, text: title + " · " + next.text }));
      };
      reportError(error, { scope: "status", tabId: owner, save: request, issue,
        notice: text => owner && owner === workspace.current.activeTabId ? tell(title + " · " + text, false, { tabId: owner })
          : issue({ tabId: owner, source: "general", text, save: request, code: error.code, severity: "warning" }) });
      return false;
    }
    const result = await writeDocument(id, { as, path });
    if (!result.ok) {
      if (result.review) {
        if (!modalRef.current && !nativeDialogRef.current) openSaves(id);
        else if (modalRef.current?.kind !== "saves") {
          setShowConflicts(true);
          setPendingSaveReview(id);
        }
      } else if (result.error.severity === "info" && result.error.kind !== "cancelled") tell(result.error, true, { tabId: id });
      return false;
    }
    return result.value.saved;
  }

  // File operations for a tab are serialized. Only show "Saving" while a project write is in flight.
  async function persistProject(id: string, path: string, doc: PixelDocument, version?: string, approveUpgrade = false) {
    setSaving(previous => new Set(previous).add(id));
    try {
      const saved = await bridge.saveProject(path, doc, version, approveUpgrade);
      if (saved.ok) resolveIssues(id, "save", "reload");
      return saved;
    } finally {
      setSaving(previous => { const next = new Set(previous); next.delete(id); return next; });
    }
  }

  // SaveManager calls the same callback for the entire selection, one tab at a time.
  // A later tab's Save As can leave its queue while the first tab is still writing.
  const batchTargets = modal?.kind === "saves"
    ? new Map(Array.from(fileQueues.current, ([id, job]) => [id, job.saveAs] as const)) : undefined;

  async function writeDocument(id: string, request: SaveRequest, reviewed?: Review, batchRevision?: number,
    pending?: DocTab[]): Promise<WriteResult> {
    if (id === workspace.current.activeTabId && !settle()) return { ok: true, value: { saved: false } };
    const write = createProjectWriter({
      tab, enqueueFile, label, currentDoc, checkWritePath, persistProject, updateWorkspace, flagConflict,
      reviewUpgrade: (path, reasons) => reviewFile({ kind: "upgrade", path, reasons }),
      chooseCopy: (path, request) => chooseUpgradeCopy(path, request, id),
      queue: fileQueues.current, batchTargets, writingPaths: writingPaths.current,
      syncDocument: profiles.syncDocument, failedSync: profiles.failedSync,
      drawing(id) {
        const job = agent.current(id);
        return job?.kind === "stream" && !!job.info.opCount;
      },
      choose(original, request) {
        const suggested = request.path ?? original.path;
        const origin = original.recovery?.sourcePath;
        const saveTitle = original.recovery
          ? label("另存恢复副本", "Save recovered copy as") + (origin ? label(" · 来源 ", " · From ") + origin : "")
          : label("保存工程", "Save project");
        const saveName = original.recovery ? original.doc.name + label("-恢复副本", "-recovered") : original.doc.name;
        return chooseProjectTarget(suggested ? stem(suggested) : saveName, saveTitle,
          suggested ?? origin ?? lastPath.current, request, id);
      },
      async onSaved(snapshot, path, notify) {
        if (runtime) void bridge.markSelfSavedPath(path).catch(error => recordDiagnostic("files.markSaved", error, id));
        lastPath.current = path;
        rememberPath(path);
        if (snapshot.recovery?.archive) {
          recoveryWrites.current.delete(id);
          const retained = await recovery.retainedCopy(snapshot, snapshot.recovery.archive, false);
          returnToPending(retained);
        }
        const saved = tab(id);
        if (saved && !isTabDirty(saved)) await clearRecovery(id);
        // A new stroke can land while the recovery copy is being cleared.
        const latest = tab(id);
        if (latest && latest.path === path && (notify || isTabDirty(latest))) {
          tell(savedLabel(latest) + basename(path), false, { tabId: id });
        }
      },
    });
    const result = await write(id, request, reviewed, batchRevision, pending);
    // SaveManager renders this same issue. Keep its retry target after the dialog closes.
    if (!result.ok && !result.review && result.error.severity !== "info") {
      tell(result.error, true, { tabId: id, source: "save", save: request });
    }
    return result;
  }

  function rememberOpenedFile(path: string, relocatedFrom?: string) {
    const paths = relocatedFrom ? [path, relocatedFrom] : [path];
    const keys = paths.map(pathKey);
    setIssues(old => clearOpenIssues(old, ...paths));
    setClosedTabs(old => old.filter(item => !item.path || !keys.includes(pathKey(item.path))));
    rememberPath(path, relocatedFrom);
  }

  async function addAgentTab(doc: PixelDocument, path: string | null, diskVersion?: string):
    Promise<Result<{ id: string; revision: number; point: symbol }>> {
    if (path) {
      const allowed = checkWritePath(path);
      if (!allowed.ok) return allowed;
      if (needsMapViewport(doc)) return { ok: false, error: new AppError("BUSY",
        label("请手动打开大地图预览。", "Open this large map manually to preview it.")) };
    }
    // Only the first canvas replaces the welcome screen. Keep any active
    // editing tools and the assigned drawing target on their original tabs.
    const background = !!workspace.current.activeTabId;
    // Flush the normal session publisher before acknowledging the new tab,
    // so a client can immediately check live_status and inspect this ID.
    const result = flushSync(() => {
      const added = addDocument(doc, path, !path, undefined, diskVersion, undefined, background);
      if (!added.ok) return added;
      if (!background) externalTab.current = added.value;
      // Capture the original history point before the tab becomes interactive.
      const { id, revision, history } = tab(added.value)!;
      return { ok: true as const, value: { id, revision, point: history.point } };
    });
    if (result.ok && path) {
      if (!background) lastPath.current = path;
      rememberOpenedFile(path);
    }
    if (result.ok) await sessionPublication.current;
    return result;
  }

  async function openFile(path: string, relocatedFrom?: string, { stillWanted = () => true, allowPreview = true, closed }: {
    stillWanted?: () => boolean; allowPreview?: boolean; closed?: SessionTab;
  } = {}): Promise<Result<string | undefined>> {
    // Native drops bypass the inert editor. Even an already open path queues a
    // preferences write, which could prompt after recovery cleanup has started.
    const skipped = { ok: true, value: undefined } as const;
    if (closeState.current.finalizing) return skipped;
    // A recent file or drop supersedes a sample as soon as the open starts, before either read finishes.
    sampleRequest.current.invalidate();
    const remember = () => rememberOpenedFile(path, relocatedFrom);
    const isOpen = () => workspace.current.tabs.find(item => item.path && pathKey(item.path) === pathKey(path));
    // A stamp draft lives in the dialog. Check its owner when each read finishes,
    // including when a later file in the batch already has a tab.
    const keepStampEditor = () => {
      const dialog = modalRef.current;
      return dialog?.kind === "brushes" && dialog.owner?.id === workspace.current.activeTabId;
    };
    const useOpenTab = (id: string): Result<string> => {
      if (!keepStampEditor() && !switchDocument(id)) return { ok: false, error: new AppError("EDIT_REJECTED",
        label("请先处理未提交的浮动选区。", "Resolve the floating selection before switching projects.")) };
      remember();
      return { ok: true, value: id };
    };
    const existing = isOpen();
    if (existing) return useOpenTab(existing.id);
    const source = checkWritePath(path);
    if (!source.ok) return source;
    const opening = openingPaths.current;
    const pending = opening.get(source.value);
    if (pending) {
      // A newer drawer click invalidates the previous guard, even for the same path.
      pending.guards.push(stillWanted);
      return pending.result;
    }
    const guards = [stillWanted];
    const wanted = () => !closeState.current.finalizing && guards.some(current => current());
    const result = openOnce();
    opening.set(source.value, { guards, result });
    try { return await result; }
    finally { opening.delete(source.value); }

    async function openOnce(): Promise<Result<string | undefined>> {
      const aseprite = /\.ase(?:prite)?$/i.test(path);
      const gif = /\.gif$/i.test(path);
      const { doc, diskVersion, destination } = aseprite || gif
        ? { doc: await (aseprite ? bridge.importAseprite(path, async layers =>
            wanted() && await reviewFile({ kind: "clip", path, layers }) === "clip") : bridge.importGif(path)),
          diskVersion: undefined, destination: undefined }
        : await bridge.openProjectFile(path);
      if (!doc || !wanted()) return skipped;
      if (destination && destination !== path) {
        relocatedFrom ??= path;
        path = destination;
      }
      const opened = isOpen();
      if (opened) return useOpenTab(opened.id);
      const destinationCheck = checkWritePath(path);
      if (!destinationCheck.ok) return destinationCheck;
      if (allowPreview && needsMapViewport(doc)) {
        remember();
        // Keep this document out of the editor and wait before advancing a multi-file import.
        await new Promise<void>(done => {
          mapPreviews.current.push({ kind: "largeMap", doc, done });
          showNextMap();
        });
        return skipped;
      }
      const imported = aseprite || gif || /\.png$/i.test(path);
      const background = keepStampEditor();
      const added = addDocument(doc, imported ? null : path, imported, undefined, diskVersion, undefined, background);
      if (!added.ok) return added;
      const id = added.value;
      if (!background) lastPath.current = path;
      // Relocating to an already open document must leave its current view alone.
      if (closed && !imported) patchTab(id, item => restoreView(item, closed));
      remember();
      if (imported) tell(label("已导入为可编辑工程 · ", "Imported as an editable project · ") + basename(path), false, { tabId: id });
      return added;
    }
  }

  async function openFiles(paths: readonly string[]) {
    const pngs = pngSequencePaths(paths);
    if (pngs && (!modalRef.current || modalRef.current.kind === "home")
      && !closeState.current.closing && !closeState.current.quitting && !closeState.current.finalizing) {
      sampleRequest.current.invalidate();
      showModal({ kind: "pngSequence", paths: pngs });
      return;
    }
    return openSeparately(paths);
  }

  async function openSeparately(paths: readonly string[]) {
    await importFiles(paths, path => lifecycle.current.openFile(path), (path, error) => reportOpenFailure({ path }, error));
  }

  function requestOpen() {
    if (nativeDialogRef.current || !runtime) return;
    sampleRequest.current.invalidate();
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
    // StatusBar derives the count from unresolved paths after each retry.
    reportError(toAppError(error, "IO"), { scope: "status", source: "open", tabId: null, open: request,
      notice: text => tell(text), issue: issue => setIssues(old => reportIssue(old, issue)) });
  }

  const historyOpenAttempts = useRef(new Map<string, symbol>());
  async function openFromHistory(request: OpenRequest) {
    const { path, relocatedFrom, closed } = request;
    // Retry and Relocate share the original path, even when they read different files.
    const key = pathKey(relocatedFrom ?? path);
    const attempt = Symbol();
    historyOpenAttempts.current.set(key, attempt);
    const stillWanted = () => historyOpenAttempts.current.get(key) === attempt;
    try {
      const opened = await openFile(path, relocatedFrom, { closed, stillWanted });
      if (!opened.ok && stillWanted()) reportOpenFailure(request, opened.error);
    } catch (error) {
      if (stillWanted()) reportOpenFailure(request, error);
    } finally {
      if (stillWanted()) historyOpenAttempts.current.delete(key);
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
            tell(error, true, { tabId: null });
          });
        } },
      relocateAction(path),
      null,
      removeRecentAction(path),
    ]);
  }

  function recoveryError(error: unknown) {
    return errorMessage(toAppError(error, "IO"));
  }

  const { closeOne, stillApproved, protectAll, finishSession } = createCloseFlow({
    workspace, recoveryWrites, closeState, tab, label, bridge, tell, resolveIssues, settle, fileQueues,
    tabTitle, setModal, saveTabRecovery, inspect: recovery.inspect, retainedCopy: recovery.retainedCopy,
    saveDocument, setFinalizing, settingsWrites, nativeDialogRef, writingPaths,
    blocked: () => !!modalRef.current && modalRef.current.kind !== "update",
    async allowClose(item) {
      if (!item.doc.material3d || !modelChanged(views[item.id]?.materialSession)) return true;
      const text = tabTitle(item) + label("的 UV 修改尚未保存到 GLB。放弃这些修改并继续关闭？",
        " has UV edits that have not been saved to GLB. Discard these edits and continue closing?");
      return runtime ? confirmDialog(text, { kind: "warning", okLabel: label("放弃 UV 修改", "Discard UV edits"),
        cancelLabel: label("取消", "Cancel") }) : window.confirm(text);
    },
    waitForDiscards: () => agent.waitForDiscards(),
    retrySettings: () => persistSettings(settingsRef.current),
    confirmPreferences: error => confirmDialog(label("偏好设置仍未保存，是否继续关闭？\n", "Preferences could not be saved. Continue closing?\n") + error,
      { title: label("偏好设置", "Preferences"), kind: "warning", okLabel: label("继续关闭", "Continue closing"),
        cancelLabel: label("取消", "Cancel") }),
    finish: kept => { if (recoveryReady) rememberSession(true, kept); },
  });

  function removeDocument(id: string, approval?: CloseApproval) {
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
    setPractice(current => current?.tabId === id ? null : current);
    updateWorkspace((previous) => closeTab(previous, id));
    setViews((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    setSync((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    if (approval?.keep || approval?.cleanup) {
      recoveryWrites.current.delete(id);
      if (approval.keep) returnToPending(approval.keep);
      else if (recoveryReady) rememberSession();
    } else if (recoveryWrites.current.has(id)) void clearRecovery(id);
  }

  // A late Agent create/open must be rolled back quietly. It is not a user
  // close, so do not add the untouched tab to the closed-tab history or show a
  // recovery prompt. The revision guard keeps a manual edit from being lost.
  function removeAgentTab(id: string, revision: number) {
    const item = tab(id);
    if (!item || item.revision !== revision || manualEditPending(id, "rollback")) return false;
    // Settling a tool can itself commit an edit.
    if (workspace.current.activeTabId === id && (!resetActiveTools() || tab(id) !== item)) return false;
    resolveIssues(id);
    agent.forget(id);
    agentReviews.current.delete(id);
    setPractice(current => current?.tabId === id ? null : current);
    updateWorkspace((previous) => closeTab(previous, id));
    setViews((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    setSync((previous) => {
      const next = { ...previous }; delete next[id]; return next;
    });
    if (recoveryWrites.current.has(id)) void clearRecovery(id);
    return !tab(id);
  }

  async function reopenClosed() {
    const saved = closedTabs[0];
    if (!saved?.path) return;
    await openFromHistory({ path: saved.path, closed: saved });
  }

  function requestClose(id = tabId) {
    if (!id || closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modalRef.current) return;
    closeState.current.closing = id;
    // An undecided prompt holds this tab's file queue even before a drawing exists.
    invalidateAgentApprovals(id);
    agent.interrupt(id);
    void closeOne(id).then(approved => {
      if (approved && stillApproved(approved.item)) removeDocument(id, approved);
    }).catch(error => tell(toAppError(error, "IO"), true, { tabId: id, source: "recovery" }))
      .finally(() => { closeState.current.closing = null; showNextMap(); });
  }

  function stepTab(step: -1 | 1) {
    const id = adjacentTab(workspace.current.tabs, workspace.current.activeTabId, step);
    if (id) switchDocument(id);
  }

  function closeSavedNeighbors(id: string, rightOnly: boolean) {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modal) return;
    if (!settle()) return;
    const neighbors = cleanNeighbors(workspace.current.tabs, id, rightOnly, fileQueues.current)
      .filter(item => !agent.current(item.id) && !(item.doc.material3d && modelChanged(views[item.id]?.materialSession)));
    if (neighbors.some((item) => item.id === workspace.current.activeTabId)) switchDocument(id);
    for (const item of neighbors) removeDocument(item.id);
    tell(label("已关闭保存完毕的工程 · ", "Closed saved projects · ") + neighbors.length);
  }

  function projectIndicators(item: DocTab, title?: string) {
    const conflict = item.diskConflict && label("磁盘版本已变化", "Changed on disk");
    const dirty = isTabDirty(item) && label("有未保存更改", "Unsaved changes");
    const busy = filters.has(item.id) && label("正在处理滤镜", "Processing filter");
    const assigned = agent.assigned === item.id && label("已指定为 Agent 作画标签", "Assigned to Agent");
    const locked = agentLockedTabs.has(item.id) && label("已锁定此标签的 Agent 写入", "Agent writes locked on this tab");
    const limited = agentScopes.has(item.id) && label("已限定 Agent 写入范围", "Agent edits limited to a selection");
    return <>
      {conflict && <AlertTriangle size={13} className="doc-conflict" role="img" aria-label={conflict} data-tip={conflict} />}
      {dirty && <i className="doc-dirty" role="img" aria-label={dirty} data-tip={dirty} />}
      {busy && <LoaderCircle size={13} className="doc-filter" role="img" aria-label={busy} data-tip={busy} />}
      {locked && <Lock className="doc-pin doc-lock" size={12} role="img" aria-label={locked} data-tip={locked} />}
      {title === undefined
        ? <DrawingBadge job={agent.drawings.get(item.id)} assigned={!!assigned} unseen={agent.unseen.has(item.id)} limited={!!limited} />
        : <>
          {assigned && <Pin className="doc-pin" size={12} role="img" aria-label={assigned} data-tip={assigned} />}
          {limited && <Scan className="doc-pin doc-scope" size={12} role="img" aria-label={limited} data-tip={limited} />}
          <span className="doc-title">{title}</span>
        </>}
    </>;
  }
  function projectList(): MenuItem[] {
    return state.tabs.map(item => ({
      commandId: "tab:" + item.id, text: item.recovery ? displayTabName(item) : tabTitle(item),
      detail: item.path ? openFolders.get(item.path) : label("未保存", "Unsaved"),
      description: tabDescription(item), icon: FileImage, checked: item.id === tabId,
      action: () => { if (item.id !== tabId) switchDocument(item.id); },
    }));
  }
  const projectListOpen = menu?.items[0]?.commandId?.startsWith("tab:") ?? false;
  function projectListButton() {
    if (state.tabs.length < 2) return null;
    const count = agentWriteChoices.length;
    const title = label("所有打开的工程", "All open projects")
      + (count ? label(` · ${count} 项待确认`, ` · ${count} pending`) : "");
    return <button type="button" className="icon-button tab-list-button" aria-haspopup="menu" aria-expanded={projectListOpen}
      aria-label={title} data-tip={title} data-pending-count={count || undefined}
      onClick={event => showMenu(event.currentTarget, projectList())}><ChevronDown aria-hidden /></button>;
  }
  // Keep switching projects and viewing requests separate, even when they share a title.
  function projectApprovals() {
    return agentWriteChoices.flatMap(({ id, tabId, review, deadline }) => {
      const item = state.tabs.find(tab => tab.id === tabId);
      if (!item) return [];
      const action = review ? label("审阅草稿", "Review draft") : label("查看待确认的写入", "Review pending write");
      return [{
        commandId: "approval:" + id, text: action + " · " + displayTabName(item), icon: Clock,
        description: tabDescription(item),
        action: () => { if (Date.now() < deadline) viewAgentApproval(id); },
      }];
    });
  }
  const contextTab = menu?.tabTarget && state.tabs.find(item => item.id === menu.tabTarget);
  // Updating the status alone must not reset the menu's keyboard focus or scroll position.
  const projectBadges = projectListOpen || paletteOpen ? new Map(state.tabs.map(item => [
    "tab:" + item.id, <span className="project-badges">{projectIndicators(item)}</span>,
  ])) : undefined;
  function requestDraftDiscard(id: string, expected: StreamDrawing) {
    const job = agent.current(id, expected);
    const item = tab(id);
    if (!item || job?.kind !== "stream") return;
    if (!job.info.opCount) { agent.cancel(id, job); return; }
    const changed = () => tell(label("草稿已更新，请核对后再丢弃。", "The draft changed. Review it before discarding."),
      false, { tabId: id, source: "agent" });
    if (job !== agent.accepted(id)) { changed(); return; }
    const name = displayTabName(item);
    const count = job.info.opCount;
    const message = label(`丢弃「${name}」的 ${count} 笔 Agent 草稿？原图将保留。`,
      `Discard the Agent draft for “${name}” (${count} ${count === 1 ? "stroke" : "strokes"})? The original will be kept.`);
    void choose(() => runtime ? confirmDialog(message, { kind: "warning", okLabel: label("确认丢弃", "Discard"),
      cancelLabel: label("取消", "Cancel") }) : Promise.resolve(window.confirm(message))).then(confirmed => {
      if (!confirmed) return;
      // Approval covers the displayed draft. A new step can arrive while the dialog is open.
      const latest = agent.current(id, job);
      if (latest?.kind !== "stream") return;
      if (latest !== agent.accepted(id) || latest.info.opCount !== count) { changed(); return; }
      agent.cancel(id, latest);
    }).catch(error => tell(error, true, { tabId: id, source: "agent" }));
  }

  function drawingActions(id: string, job: AgentDrawing): DrawingAction[] {
    if (job.kind === "playback") return [
      { text: label("立即完成作画", "Finish drawing now"), icon: SkipForward, action: job.skip },
      { text: label("取消本次作画，保留原图", "Cancel drawing and keep original"), icon: X, action: () => agent.cancel(id, job) },
    ];
    const empty = !job.info.opCount;
    const group = !!job.info.brushes;
    const review = group || !!job.target.authorization;
    const stop = group ? label("全部停止", "Stop all") : label("停止作画", "Stop drawing");
    return [
      { text: group ? label("审阅整张草稿", "Review group draft")
          : review ? label("审阅草稿", "Review draft") : label("应用并结束", "Apply and finish"),
        button: { kind: "finish", caption: review ? label("审阅", "Review") : label("应用", "Apply") },
        icon: review ? Eye : Check, disabled: empty, action: () => keepAgentStream(job) },
      { text: empty ? stop : group ? label("全部停止并保留草稿", "Stop all and keep draft") : label("停止并保留草稿", "Stop and keep draft"),
        button: { kind: "stop", caption: empty ? stop : label("停笔留稿", "Stop & keep") },
        icon: Square, action: () => agent.interrupt(id, job) },
      { text: label("丢弃草稿，保留原图", "Discard draft and keep original"),
        button: { kind: "discard", caption: label("丢弃", "Discard") },
        icon: Trash2, disabled: empty, action: () => requestDraftDiscard(id, job) },
    ];
  }
  function tabMenu(item: DocTab): MenuItem[] {
    const id = item.id;
    const count = (right: boolean) => cleanNeighbors(state.tabs, id, right, fileQueues.current)
      .filter(item => !agent.current(item.id) && !(item.doc.material3d && modelChanged(views[item.id]?.materialSession))).length;
    const job = agent.drawings.get(id);
    const agentOptions: MenuItem[] = runtime ? [
      { text: agent.assigned === id ? label("取消指定作画标签", "Unassign Agent tab") : label("指定为 Agent 作画标签", "Assign tab to Agent"),
        icon: Pin, action: () => agent.assign(agent.assigned === id ? null : id) },
      { text: agentReadOnly || agentLockedTabs.has(id) ? label("复制此标签的评审指令", "Copy review instructions")
        : label("复制此标签的作画指令", "Copy drawing instructions"), icon: Copy, action: async () => {
          const current = tab(id);
          if (!current) return;
          const text = agentHandoff(current, agentReadOnlyRef.current, agentLockedRef.current, agentScopesRef.current.get(id),
            resumeTargets.current.has(id) || agentConfirmWritesRef.current && scopedApprovalRef.current);
          if (await copyAgentText(text)) tell(label("已复制指令 · ", "Copied instructions · ") + tabTitle(current), false, { tabId: id });
        } },
    ] : [];
    if (runtime && resumeTargets.current.has(id)) agentOptions.push({
      text: label("查看续画指令", "View continuation instructions"), icon: History,
      action: () => { if (tab(id)) setResumeDialogId(id); },
    });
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

  function requestQuit() {
    if (closeState.current.closing || closeState.current.quitting || nativeDialogRef.current || modalRef.current) return;
    if (macro) {
      // Use the editor's own unsaved-action and between-files stop handling.
      macroCloseRequest.current?.();
      return;
    }
    if (!settle()) return;
    closeState.current.quitting = true;
    invalidateAgentApprovals(null);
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

  async function resumeAgentCopy(row: RecoverySnapshot, version: number): Promise<Result<void>> {
    const check = () => {
      if (agentReadOnlyRef.current) return new AppError("READ_ONLY", label("本次会话只读。", "This session is read-only."));
      if (modalRef.current?.kind !== "recovery" || closeState.current.quitting || !pendingRecovery.current.includes(row)) {
        return new AppError("RECOVERY_CHANGED", recoveryError(bridge.RECOVERY_CHANGED));
      }
    };
    function failed(error: unknown): Result<void> {
      const failure = toAppError(error, "IO");
      if (!isAgentInterruption(failure)) recordDiagnostic("agent.resume", failure, null);
      return { ok: false, error: new AppError(failure.code, recoveryError(failure), { cause: failure, details: failure.details }) };
    }
    const blocked = check();
    if (blocked) return { ok: false, error: blocked };
    try {
      const verified = await tryVerifyResumeCopy(row, version, label(" · 续画副本", " · Continuation"),
        refreshRecovery, bridge.tryOpenRecoverySnapshot, bridge.RECOVERY_CHANGED);
      if (!verified.ok) return failed(verified.error);
      const invalid = check();
      if (invalid) return { ok: false, error: invalid };
      // No ownership transfer, source path, implicit assignment or permission.
      const added = addDocument(verified.value.doc, null, true);
      if (!added.ok) return added;
      resumeTargets.current.set(added.value, verified.value.target);
      setModal(null);
      setResumeDialogId(added.value);
      return { ok: true, value: undefined };
    } catch (error) { return failed(error); }
  }

  async function recover(ids: string[], discard: boolean, versions: Record<string, number>) {
    const restore = createRestore({ bridge, recoverySnapshots, lastSession, label, recoveryError, openFile, addDocument, tab,
      patchTab, setRecoverySnapshots, switchDocument, forgetAgentArchive, tell, setModal });
    return restore(ids, discard, versions);
  }

  function rememberSession(exiting = false, kept: PendingRecovery[] = []) {
    try {
      const items = recoverySession(workspace.current, lastSession, pendingRecovery.current, !!settingsRef.current.recoveryIntervalSec,
        recoveryScan === "failed", exiting, kept);
      if (items.length) localStorage.setItem(SESSION_KEY, JSON.stringify(items));
      else localStorage.removeItem(SESSION_KEY);
    } catch (error) {
      // Snapshot archives remain usable when web storage is unavailable.
      recordDiagnostic("recovery.sessionWrite", error, null);
    }
  }

  function endQuit(closed: boolean) {
    // Keep timers and native file drops suspended until the webview goes away.
    // A late tick must not repopulate the session we just finished clearing.
    if (closed) return;
    const { finalizing } = closeState.current;
    closeState.current.quitting = false;
    closeState.current.finalizing = false;
    setFinalizing(false);
    // Resume suspended backups if closing was cancelled.
    if (finalizing && runtime && settingsRef.current.recoveryIntervalSec) recoveryTick();
    showNextMap();
  }

  function replacePendingUpdate(next: Update | null) {
    const previous = pendingUpdateRef.current;
    pendingUpdateRef.current = next;
    if (previous && previous !== next) void previous.close().catch(error => recordDiagnostic("update.close", error, null));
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
      if (!mountedRef.current) {
        if (found) void found.close().catch(error => recordDiagnostic("update.close", error, null));
        return;
      }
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
      recordDiagnostic("update.check", error, null);
      if (mountedRef.current && check.foreground) {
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
    const installGuard = typeof installingUpdateRef !== "undefined" ? installingUpdateRef : null;
    if (installGuard?.current || !pendingUpdateRef.current) return;
    if (installGuard) installGuard.current = true;
    const isMounted = () => typeof mountedRef === "undefined" || mountedRef.current;
    try {
    const info = installInfoRef.current ?? await ensureInstallInfo().catch(error => {
      recordDiagnostic("update.installInfo", error, null);
      if (isMounted()) {
        setUpdateState({ kind: "error", message: label("无法读取安装信息，请重新检查更新。",
          "Could not read the installation details. Check for updates again.") });
      }
      return null;
    });
    const update = pendingUpdateRef.current;
    if (!isMounted() || !update || !info?.canSelfUpdate || closeState.current.closing || closeState.current.quitting) return;
    if (!settle()) return;
    closeState.current.quitting = true;
    invalidateAgentApprovals(null);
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
    } finally {
      if (installGuard) installGuard.current = false;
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

  const reloadTabFromDisk = createDiskReader({
    tab, enqueueFile, label, bridge, flagConflict, editDocument, drawing: id => !!agent.current(id),
    settle: id => id !== workspace.current.activeTabId || settle(),
    onReload(item, path, diskVersion) {
      agentReviews.current.delete(item.id);
      updateWorkspace(state => markSaved(state, item.id, { revision: item.revision, path, diskVersion }));
      resolveIssues(item.id, "save", "reload", "recovery");
      void clearRecovery(item.id);
      tell(label("已从磁盘重新加载 · ", "Reloaded from disk · ") + basename(path), false, { tabId: item.id });
    },
  });

  const [manualAgentCopy, setManualAgentCopy] = useState<string | null>(null);
  const resumeTargets = useRef(new Map<string, ResumeTarget>());
  const [resumeDialogId, setResumeDialogId] = useState<string | null>(null);
  const resumedTab = resumeDialogId && state.tabs.find(item => item.id === resumeDialogId);
  async function copyAgentText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      recordDiagnostic("agent.clipboard.manual", error);
      setManualAgentCopy(text);
      return false;
    }
  }
  const [agentReadOnly, setAgentReadOnly] = useState(false);
  const agentReadOnlyRef = useRef(false);
  const agentLockedRef = useRef<ReadonlySet<string>>(agentLockedTabs);
  function setAgentWriteScope(id: string, scope: AgentWriteScope | null) {
    const item = tab(id);
    if (!item || agent.current(id) || (scope && !agentScopeInfo(item.doc, scope)?.valid)) return;
    const next = new Map(agentScopesRef.current);
    if (scope) next.set(id, scope); else next.delete(id);
    agentScopesRef.current = next;
    setAgentScopes(next);
    invalidateAgentApprovals(id);
  }
  async function copyAgentSelection() {
    if (!active || !checkPixelCommand()) return;
    const previous = agentScopesRef.current.get(tabId);
    const valid = () => matchesEditTarget(tab(), active) && currentChannel.current === "diffuse"
      && currentAgentFrames.current === frameRange && agentScopesRef.current.get(tabId) === previous
      && !agentReadOnlyRef.current && !agentLockedRef.current.has(tabId) && !agent.current(tabId)
      && !manualEditPending(tabId) && !closeState.current.quitting && !closeState.current.finalizing && closeState.current.closing !== tabId;
    const stale = () => tell(label("请核对选区、帧和可写图层后重试。", "Check the selection, frames and writable layer, then retry."));
    const next = valid() && selectedAgentScope(active, frameRange, previous);
    if (!next) { stale(); return; }
    const describe = (scope: AgentWriteScope) => {
      const info = agentScopeInfo(active.doc, scope)!;
      const layer = active.doc.layers.find(item => item.id === info.layerId)?.name ?? info.layerId;
      const frames = agentFrameList(info.frames) || "—";
      return [layer, label("第 " + frames + " 帧", "Frames " + frames), `(${info.bounds.x}, ${info.bounds.y})`,
        scope.pixels + label(" 像素/帧", " px/frame")].join(" · ");
    };
    const detail = describe(next.scope);
    if (next.replace && previous) {
      const message = label("用当前选区（含孔洞）替换此标签原有的 Agent 写入范围？",
        "Replace the Agent write limit on this tab with the current selection, including its holes?")
        + "\n" + label("原范围　", "Previous  ") + describe(previous) + "\n" + label("新选区　", "Selection  ") + detail;
      const confirmed = await choose(() => confirmDialog(message, { kind: "warning",
        okLabel: label("替换并复制", "Replace and copy"), cancelLabel: label("取消", "Cancel") }));
      if (!confirmed) return;
      if (!valid()) { stale(); return; }
    }
    if (next.scope !== previous) setAgentWriteScope(tabId, next.scope);
    if (agentScopesRef.current.get(tabId) !== next.scope) { stale(); return; }
    const text = agentHandoff(active, agentReadOnlyRef.current, agentLockedRef.current, next.scope,
      resumeTargets.current.has(tabId) || agentConfirmWritesRef.current && scopedApprovalRef.current);
    if (await copyAgentText(text)) tell(label("已限定并复制 · ", "Limited and copied · ") + detail, false, { tabId });
  }
  const agentConfirmKey = "pixelpen.agentConfirmWrites";
  const [agentConfirmWrites, setAgentConfirmWrites] = useState(() => {
    try { return localStorage.getItem(agentConfirmKey) === "1"; }
    catch (error) { recordDiagnostic("agent.confirm.load", error, null); return false; }
  });
  const agentConfirmWritesRef = useRef(agentConfirmWrites);
  const [brushLimit, setBrushLimit] = useState(loadBrushLimit);
  const [markedBrush, setMarkedBrush] = useState<{ tabId: string; streamId: string; id: string }>();
  function brushSelection(tabId: string, streamId: string) {
    const current = markedBrush?.tabId === tabId && markedBrush.streamId === streamId ? markedBrush.id : undefined;
    return { id: current, toggle: (id: string) => setMarkedBrush(id === current ? undefined : { tabId, streamId, id }) };
  }
  const brushLimitRef = useRef(brushLimit);
  function changeBrushLimit(value: number) {
    const next = sanitizeBrushLimit(value);
    brushLimitRef.current = next;
    setBrushLimit(next);
    saveBrushLimit(next);
  }
  function stopAgentBrush(id: string, streamId: string, brushId: string): string | undefined {
    const current = agent.current(id);
    if (current?.kind !== "stream" || current.streamId !== streamId) return;
    if (!agent.stopBrush(id, streamId, brushId)) {
      return current !== agent.accepted(id)
        ? label("保存时未能停笔，请重试。", "Couldn’t stop while saving. Try again.")
        : label("画笔状态已变化，未能停笔。", "The brush changed. Couldn’t stop it.");
    }
    // A minimized prompt still belongs to the old allocation. Release just
    // that request, without cancelling any other brush or another tab.
    if (agentWriteChoices.some(p => p.tabId === id && p.streamId === streamId)) invalidateAgentApprovals(id);
  }
  const scopedApprovalKey = "pixelpen.agentScopedApproval";
  const [scopedApproval, setScopedApproval] = useState(() => {
    try { return localStorage.getItem(scopedApprovalKey) === "1"; }
    catch (error) { recordDiagnostic("agent.scope.load", error, null); return false; }
  });
  const scopedApprovalRef = useRef(scopedApproval);
  const agentPolicyEpoch = useRef(new Map<string, number>());
  const [agentWritePrompt, setAgentWritePrompt] = useState<AgentWritePrompt | null>(null);
  const [agentWriteChoices, setAgentWriteChoices] = useState<AgentWritePrompt[]>([]);
  const [approvalsHidden, setApprovalsHidden] = useState(false);
  const agentWriteQueue = useRef<{ current: AgentWritePrompt | null; waiting: AgentWritePrompt[] }>({ current: null, waiting: [] });
  const agentWriteAlive = useRef(true);
  const agentWorkspaceEpoch = useRef(0);
  useEffect(() => {
    for (const entry of agentWriteChoices) {
      if (entry.tabId === null) continue; // Opening or creating a tab has no document owner yet.
      const item = tab(entry.tabId);
      const owner = entry.streamId && agent.current(entry.tabId);
      if (!item || item.revision !== entry.revision || item.path !== entry.path ||
        (entry.grant && !authorizationTargetValid(entry.grant, item)) ||
        (entry.streamId && (!owner || owner.kind !== "stream" || owner.streamId !== entry.streamId))) invalidateAgentApprovals(entry.tabId);
    }
  }, [agentWriteChoices, state.tabs, agent.drawings]);
  useEffect(() => {
    agentWriteAlive.current = true;
    return () => {
      // Never leave a queued request waiting on a dismissed editor.
      agentWriteAlive.current = false;
      const queue = agentWriteQueue.current;
      const pending = [queue.current, ...queue.waiting].filter((entry): entry is AgentWritePrompt => !!entry);
      queue.current = null;
      queue.waiting = [];
      for (const entry of pending) entry.resolve(false);
    };
  }, []);
  // A closed tab leaves the lock set, whichever path removed it.
  useEffect(() => {
    const locked = agentLockedRef.current;
    const open = new Set(state.tabs.map(item => item.id));
    for (const id of resumeTargets.current.keys()) if (!open.has(id)) resumeTargets.current.delete(id);
    if (resumeDialogId && !open.has(resumeDialogId)) setResumeDialogId(null);
    for (const id of agentPolicyEpoch.current.keys()) if (!open.has(id)) agentPolicyEpoch.current.delete(id);
    const scopes = agentScopesRef.current;
    if ([...scopes.keys()].some(id => !open.has(id))) {
      agentScopesRef.current = new Map([...scopes].filter(([id]) => open.has(id)));
      setAgentScopes(agentScopesRef.current);
    }
    if ([...locked].every(id => open.has(id))) return;
    const next = new Set([...locked].filter(id => open.has(id)));
    agentLockedRef.current = next;
    setAgentLockedTabs(next);
  }, [state.tabs]);
  function setAgentTabLock(id: string, locked: boolean) {
    const next = new Set(agentLockedRef.current);
    if (locked) next.add(id); else next.delete(id);
    agentLockedRef.current = next;
    setAgentLockedTabs(next);
    // Locking stops the live stream immediately; accepted strokes stay in recovery.
    if (locked) {
      invalidateAgentApprovals(id);
      agent.interrupt(id);
    }
  }
  function changeAgentConfirmWrites(value: boolean) {
    if (value && !agentConfirmWritesRef.current) {
      invalidateAgentApprovals(null);
      agent.interruptAll();
    }
    agentConfirmWritesRef.current = value;
    setAgentConfirmWrites(value);
    try { localStorage.setItem(agentConfirmKey, value ? "1" : "0"); }
    catch (error) { recordDiagnostic("agent.confirm.save", error, null); }
  }
  function changeScopedApproval(value: boolean) {
    if (!value && scopedApprovalRef.current) {
      for (const { id } of workspace.current.tabs) {
        const job = agent.current(id);
        if (job?.kind === "stream" && job.target.authorization) job.interrupt();
        invalidateAgentApprovals(id);
      }
    }
    scopedApprovalRef.current = value;
    setScopedApproval(value);
    try { localStorage.setItem(scopedApprovalKey, value ? "1" : "0"); }
    catch (error) { recordDiagnostic("agent.scope.save", error, null); }
  }
  function invalidateAgentApprovals(id: string | null) {
    // A preflight can return after the user has already cancelled closing.
    if (id === null) agentWorkspaceEpoch.current++;
    const ids = id === null ? workspace.current.tabs.map(item => item.id) : [id];
    for (const tabId of ids) {
      agentPolicyEpoch.current.set(tabId, (agentPolicyEpoch.current.get(tabId) ?? 0) + 1);
    }
    const queue = agentWriteQueue.current;
    const waiting = queue.waiting.length;
    queue.waiting = queue.waiting.filter(item => {
      if (id !== null && item.tabId !== id) return true;
      item.resolve(false);
      return false;
    });
    if (queue.current && (id === null || queue.current.tabId === id)) answerAgentWriteConfirmation(false, queue.current.id);
    else if (queue.waiting.length !== waiting) publishAgentApprovals();
  }
  async function askAgentWriteConfirmation(detail: Omit<AgentWritePrompt, "id" | "resolve" | "deadline">, deadline: number, signal?: AbortSignal): Promise<AgentDecision> {
    const { closing, quitting, finalizing } = closeState.current;
    if (!agentWriteAlive.current || signal?.aborted || quitting || finalizing) return false;
    if (detail.tabId === null ? closing || (detail.source !== "open" && detail.source !== "create")
      : closing === detail.tabId || !tab(detail.tabId)) return false;
    return new Promise<AgentDecision>((resolve) => {
      const queue = agentWriteQueue.current;
      const entry: AgentWritePrompt = { ...detail, phase: detail.phase ?? (detail.review ? "reviewing" : "confirming"), deadline,
        id: crypto.randomUUID(), resolve: accepted => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", dismiss);
        resolve(accepted);
      } };
      // A prompt can expire behind another tab's dialog. Release its file queue
      // without dismissing or answering the other tab's request.
      const dismiss = () => {
        if (queue.current === entry) answerAgentWriteConfirmation(false, entry.id);
        else {
          queue.waiting = queue.waiting.filter(item => item !== entry);
          publishAgentApprovals();
          entry.resolve(false);
        }
      };
      const timer = setTimeout(dismiss, Math.max(0, deadline - Date.now()));
      signal?.addEventListener("abort", dismiss, { once: true });
      if (queue.current) queue.waiting.push(entry);
      else {
        queue.current = entry;
        setApprovalsHidden(false);
      }
      publishAgentApprovals();
    });
  }
  function publishAgentApprovals() {
    const { current, waiting } = agentWriteQueue.current;
    if (current?.tabId === null || waiting.some(entry => entry.tabId === null)) setApprovalsHidden(false);
    setAgentWritePrompt(current);
    setAgentWriteChoices(current ? [current, ...waiting] : []);
  }
  function viewAgentApproval(id: string) {
    const queue = agentWriteQueue.current;
    if (queue.current?.id !== id) {
      const index = queue.waiting.findIndex(item => item.id === id);
      if (index < 0 || !queue.current) return;
      [queue.current, queue.waiting[index]] = [queue.waiting[index], queue.current];
      publishAgentApprovals();
    }
    setApprovalsHidden(false);
  }
  function answerAgentWriteConfirmation(accept: AgentDecision, id: string) {
    const queue = agentWriteQueue.current;
    const current = queue.current;
    if (!current || current.id !== id) return;
    queue.current = queue.waiting.shift() ?? null;
    // Show the next queued request before waking this one so a synchronous
    // rejection cannot reorder the queue.
    publishAgentApprovals();
    current.resolve(accept);
  }
  const waitingForDemoInk = useRef(new Set<string>());
  const pendingEditTab = useRef<string | null>(null);
  pendingEditTab.current = draft || documentDraft || floating || opacityDraft || referenceDraft || modal ? tabId : null;

  function tryAgentDrawing() {
    if (agentReadOnlyRef.current) return;
    closeModal();
    const id = crypto.randomUUID();
    const name = label(...sampleNames.potion);
    const opened = addDocument(freshDocument(name, 32, 32), null, false, id);
    if (!opened.ok) { fail(opened.error); return; }
    externalTab.current = opened.value;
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
      const failure = toAppError(error);
      if (!isAgentInterruption(failure)) {
        tell(label("Agent 试画失败", "Agent demo failed") + " · " + errorMessage(failure), true, { tabId: tab(id) ? id : null, source: "agent" });
      }
    }).finally(() => waitingForDemoInk.current.delete(id));
  }

  function commitAgentDrawing(snapshot: DocTab, nextDoc: PixelDocument, name: string, streamTarget?: StreamDrawing["target"]): Result<number> {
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
    if (!ok) return agentFailure("EDIT_REJECTED", "The editor could not apply this operation.");
    const revision = tab(snapshot.id)!.revision;
    if (revision !== snapshot.revision) agent.completed(snapshot.id, revision, workspace.current.activeTabId !== snapshot.id);
    return { ok: true, value: revision };
  }

  function retainAgentDraft(job: StreamDrawing) {
    if (!job.info.opCount) return;
    waitingForDemoInk.current.delete(job.target.id);
    const item = tab(job.target.id);
    const draft = { docId: job.recoveryId, name: job.strokes.preview.name, sourceTabId: job.target.id, unverified: true,
      sourcePath: item?.path ?? item?.recovery?.sourcePath, modifiedAtMs: Date.now() };
    draftsDuringScan.current?.add(draft.docId);
    setRecoverySnapshots(old => [draft, ...old.filter(row => row.docId !== draft.docId)]);
    // Show the latest draft immediately. Only enrich this exact entry, since
    // it may have been recovered or discarded while the directory was read.
    void bridge.listRecoverySnapshots().then(rows => {
      const saved = rows.find(row => row.docId === draft.docId);
      if (!saved) return;
      setRecoverySnapshots(old => old.map(row => row === draft ? { ...row, ...saved, unverified: false } : row));
    }).catch(error => recordDiagnostic("agent.draft.list", error, job.target.id));
  }

  function manualEditPending(id: string, reason?: "rollback") {
    // A stamp draft lives inside the dialog. Closing its owner would lose it,
    // but the separate stamp canvas can coexist with live drawing.
    if (reason === "rollback" && modalRef.current?.kind === "brushes" && modalRef.current.owner?.id === id) return true;
    return id === workspace.current.activeTabId && (!!floatRef.current || !!view.current?.hasPendingEdit?.());
  }

  const { handleAgentOpRequest, keepAgentStream } = createAgentBridge({
    bridge, agent, workspace, closeState, fileQueues, agentReadOnlyRef, agentConfirmWritesRef, brushLimitRef,
    agentLockedRef, agentScopesRef, agentPolicyEpoch, scopedApprovalRef, resumeTargets,
    agentReviews, draftsDuringScan, waitingForDemoInk, frameRange, tab, pathKey, currentDoc,
    tabTitle, manualEditPending, setPlaying, freshDocument, addAgentTab, agentWorkspaceEpoch, enqueueFile, agentPhase, askAgentWriteConfirmation,
    removeAgentTab,
    async openFile(path) {
      const allowed = checkWritePath(path);
      if (!allowed.ok) return allowed;
      try { return { ok: true, value: await bridge.openProjectFile(path) }; }
      catch (error) { return { ok: false, error: toAppError(error, "IO") }; }
    },
    commitAgentDrawing, persistProject, flagConflict, updateWorkspace, patchTab, clearRecovery, saveTabRecovery,
    retainAgentDraft, resolveIssues, label, shortcutTitle, tell, errorMessage, now: Date.now,
  });

  function handleExternalFileChange(payload: { path: string; modifiedMs: number }) {
    const match = workspace.current.tabs.find(item => item.path && pathKey(item.path) === pathKey(payload.path));
    if (!match || closeState.current.finalizing) return;
    void reloadTabFromDisk(match.id, payload.path).then(result => {
      if (result.ok || diskConflict(result.error)) return;
      const current = tab(match.id);
      if (current?.path && pathKey(current.path) === pathKey(payload.path)) {
        tell(result.error, true, { tabId: match.id, source: "reload" });
      }
    });
  }

  const lifecycle = useRef({
    handleWindowClose,
    openFile,
    openFiles,
    fail,
    editDocument,
    recoveryTick,
    runUpdateCheck,
    handleAgentOpRequest,
    handleExternalFileChange,
  });
  lifecycle.current = {
    handleWindowClose,
    openFile,
    openFiles,
    fail,
    editDocument,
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
        const startup = tryNormalizedSettings(saved === null ? {} : JSON.parse(saved));
        if (startup.ok) useStartupSettings(startup.value);
        else settingsReadFailed(startup.error);
      } catch (error) { settingsReadFailed(error); }
      setSettingsLoaded(true);
      return;
    }
    settingsReady.current = bridge.loadSettings()
      .then(stored => {
        const startup = tryNormalizedSettings(stored);
        if (startup.ok) useStartupSettings(startup.value, stored);
        else settingsReadFailed(startup.error);
      })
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
        .catch(error => recordDiagnostic("window.state", error, null));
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
      if (!stopped) lifecycle.current.handleWindowClose();
    });
    const backdropClose = (event: MouseEvent) => {
      if (!hitsWindowClose(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "click") lifecycle.current.handleWindowClose();
    };
    // Suppress the backdrop's default focus change while a field is being edited.
    document.addEventListener("mousedown", backdropClose, true);
    document.addEventListener("click", backdropClose, true);
    const drop = getCurrentWebview().onDragDropEvent((event) => {
      if (stopped || event.payload.type !== "drop" || nativeDialogRef.current || document.querySelector("dialog[open]")) return;
      // Native drop positions are physical pixels, whereas hit testing uses CSS pixels.
      const { paths: dropped, position } = event.payload;
      if (referenceDrop.current && position && dropped.length === 1 && /\.(png|gif)$/i.test(dropped[0])
        && document.elementFromPoint(position.x / devicePixelRatio, position.y / devicePixelRatio)?.closest(".ref-board-body")) {
        referenceDrop.current(dropped[0]);
        return;
      }
      const paths = event.payload.paths.filter(name => OPEN_EXTENSIONS.includes(name.split(".").at(-1)?.toLowerCase() ?? ""));
      void lifecycle.current.openFiles(paths).catch(error => lifecycle.current.fail(error));
    });
    const pendingWrites = new Map<string, AbortController>();
    const agentCancelSub = win.listen<string | { requestId: string; cancelRequest: boolean }>("pixelpen://agent-op-cancelled", ({ payload }) => {
      if (stopped) return;
      if (typeof payload === "string") pendingWrites.get(payload)?.abort();
      else if (payload?.requestId) pendingWrites.get(payload.requestId)?.abort(payload.cancelRequest ? "cancelRequest" : undefined);
    });
    const agentOpSub = win.listen<bridge.AgentRequest>("pixelpen://agent-op-request", ({ payload }) => {
      if (stopped || !payload?.requestId || pendingWrites.has(payload.requestId)) return;
      const controller = payload.checkWrite ? new AbortController() : undefined;
      if (controller) pendingWrites.set(payload.requestId, controller);
      void lifecycle.current.handleAgentOpRequest(payload, controller?.signal).finally(() => {
        if (controller) pendingWrites.delete(payload.requestId);
      });
    });
    const externalChangeSub = win.listen<{ path: string; modifiedMs: number }>(
      "pixelpen://external-file-changed",
      ({ payload }) => {
        if (!stopped && payload?.path) lifecycle.current.handleExternalFileChange(payload);
      },
    );
    const missingAgentListener = () => {
      if (!stopped) tell(label("无法接收 Agent 操作，请保存工程后重启。", "Agent controls are unavailable. Save your work and restart."),
        true, { tabId: null, source: "agent" });
    };
    const subscriptions = [
      trackSubscription("window.focus", focusChanged),
      trackSubscription("window.resize", resized),
      trackSubscription("window.close", close, () => {
        if (!stopped) tell(label("无法监听窗口关闭，请在退出前手动保存。", "Close monitoring is unavailable. Save manually before exiting."), true, { tabId: null });
      }),
      trackSubscription("window.drop", drop, () => {
        if (!stopped) tell(label("拖放不可用，请使用“文件 → 打开”。", "Drag and drop is unavailable. Use File → Open."), true, { tabId: null });
      }),
      trackSubscription("window.agentRequests", agentOpSub, missingAgentListener),
      trackSubscription("window.agentCancel", agentCancelSub, missingAgentListener),
    ];
    subscriptions.push(trackSubscription("files.externalChange", externalChangeSub, () => {
      if (!stopped) tell(label("文件监视不可用，保存前仍会核对磁盘版本。", "File watching is unavailable. Disk versions will still be checked on save."));
    }));
    void bridge.launchPath().then(async (path) => {
      if (stopped || !path) return;
      const opened = await lifecycle.current.openFile(path);
      if (!stopped && !opened.ok) reportOpenFailure({ path }, opened.error);
    }).catch((error) => { if (!stopped) lifecycle.current.fail(error); })
      .finally(() => { if (!stopped) setLaunchReady(true); });
    // A stream may stop before the startup scan returns. Keep its live entry without opening a dialog.
    draftsDuringScan.current = new Set();
    let scan = 0;
    const paint = requestAnimationFrame(() => {
      scan = requestAnimationFrame(() => {
        let failed = false;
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
        }).catch((error) => {
          if (stopped) return;
          failed = true;
          tell(label("无法读取恢复清单，下次启动时会重试。", "Could not list recovery files. PixelPen will retry at next launch.")
            + " " + errorMessage(error), true, { tabId: null, source: "recovery" });
        }).finally(() => {
          if (stopped) return;
          draftsDuringScan.current = null;
          setRecoveryScan(failed ? "failed" : "ready");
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
      for (const release of subscriptions) release();
      document.removeEventListener("mousedown", backdropClose, true);
      document.removeEventListener("click", backdropClose, true);
      for (const controller of pendingWrites.values()) controller.abort();
    };
  }, []);

  useEffect(() => {
    if (!runtime || platform !== "macos") return;
    let stopped = false;
    const notify = () => { if (!stopped) setFinderPending(true); };
    const subscription = getCurrentWindow().listen("pixelpen://finder-files", notify);
    // Subscribe before draining so a launch event cannot fall in between.
    const release = trackSubscription("window.finder", subscription.then(stop => { notify(); return stop; }),
      error => { if (!stopped) fail(error); });
    return () => {
      stopped = true;
      release();
    };
  }, [platform]);

  useEffect(() => {
    if (finderBatch === "busy" || (!finderPending && !finderBatch.length)
      || !settingsLoaded || !recoveryReady || splashOpen || tourModalOpen
      || nativeDialog || finalizing || (pendingModal && pendingModal.kind !== "home")) return;
    // Taking empties the native queue. Keep the batch until we can recheck the
    // dialog gates, and consume notifications only when starting another take.
    setFinderBatch("busy");
    const drain = async () => {
      if (!finderBatch.length) {
        setFinderPending(false);
        return bridge.takeFinderFiles();
      }
      setModal(current => current?.kind === "home" ? null : current);
      // Finder delivers projects only. Stop both queued and in-flight reads on unmount.
      const stillWanted = () => mountedRef.current;
      await importFiles(finderBatch, async path => {
        if (!stillWanted()) return { ok: true, value: undefined };
        const opened = await lifecycle.current.openFile(path, undefined, { stillWanted });
        if (opened.ok && opened.value) externalTab.current = opened.value;
        return opened;
      }, (path, error) => { if (stillWanted()) reportOpenFailure({ path }, error); });
      return [];
    };
    void drain().then(paths => {
      if (mountedRef.current) setFinderBatch(paths);
    }, error => {
      if (!mountedRef.current) return;
      setFinderBatch([]);
      lifecycle.current.fail(error);
    });
  }, [finderPending, finderBatch, settingsLoaded, recoveryReady, splashOpen, tourModalOpen, nativeDialog, finalizing, pendingModal]);

  const publishedSession = useRef("");
  const sessionPublication = useRef<Promise<void> | null>(null);
  const watchedPaths = useRef("");
  const liveMetaRef = useRef<{
    activeTabId: string | null;
    tabs: { id: string; doc: PixelDocument; path: string | null; activeFrame: number; activeLayer: number; dirty: boolean; revision: number; title: string }[];
  } | null>(null);
  const liveMeta = useMemo(() => {
    const prev = liveMetaRef.current;
    if (prev && prev.activeTabId === state.activeTabId && prev.tabs.length === state.tabs.length
      && state.tabs.every((item, i) => {
        const p = prev.tabs[i];
        return p.id === item.id && p.doc === item.doc && p.path === item.path
          && (p.activeFrame === item.activeFrame || (playing && item.id === state.activeTabId))
          && p.activeLayer === item.activeLayer
          && p.revision === item.revision && p.dirty === isTabDirty(item) && p.title === tabTitle(item);
      })) {
      return prev;
    }
    const next = {
      activeTabId: state.activeTabId,
      tabs: state.tabs.map(item => ({
        id: item.id, doc: item.doc, path: item.path, activeFrame: item.activeFrame,
        activeLayer: item.activeLayer, dirty: isTabDirty(item), revision: item.revision, title: tabTitle(item),
      })),
    };
    liveMetaRef.current = next;
    return next;
  }, [state, playing]);

  useLayoutEffect(() => {
    if (!runtime) return;
    const reviewMode = (agentConfirmWrites && scopedApproval) ||
      state.tabs.some(item => resumeTargets.current.has(item.id) || !!agent.accepted(item.id)?.target.authorization);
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
      brushPolicy: brushPolicy(item, brushLimit, agentScopes.get(item.id)),
      agentLocked: agentLockedTabs.has(item.id),
      writeScope: agentScopeInfo(item.doc, authorizationBoundary(agent.accepted(item.id)?.target.authorization) ?? agentScopes.get(item.id)),
    }));
    const publish = (tabs: bridge.LiveTabSummary[]) => {
      const summaryKey = JSON.stringify([liveMeta.activeTabId, agent.assigned, tabs, agentReadOnly, reviewMode]);
      if (summaryKey === publishedSession.current) return;
      publishedSession.current = summaryKey;
      sessionPublication.current = bridge.updateLiveSessionState(liveMeta.activeTabId, agent.assigned, tabs, agentReadOnly, reviewMode).catch(error => {
        if (publishedSession.current === summaryKey) publishedSession.current = "";
        recordDiagnostic("agent.session.publish", error, liveMeta.activeTabId);
      });
    };
    publish(summaries);
    const openPaths = liveMeta.tabs.map((item) => item.path).filter((p): p is string => Boolean(p)).sort();
    const pathsKey = JSON.stringify(openPaths);
    if (pathsKey !== watchedPaths.current) {
      watchedPaths.current = pathsKey;
      void bridge.watchOpenPaths(openPaths).catch(error => {
        recordDiagnostic("files.watch", error, null);
        if (watchedPaths.current === pathsKey) watchedPaths.current = "";
      });
    }

    // Only the playing tab's frame is sampled. A target, policy or document
    // change (including a background create) or pause publishes immediately.
    if (!playing) return;
    let sampledFrame = frame;
    const timer = window.setInterval(() => {
      const current = tab();
      if (!current || current.id !== liveMeta.activeTabId || current.activeFrame === sampledFrame) return;
      sampledFrame = current.activeFrame;
      publish(summaries.map(item => item.id === current.id ? { ...item, activeFrame: sampledFrame } : item));
    }, 250);
    return () => window.clearInterval(timer);
  }, [liveMeta, playing, agentReadOnly, agent.assigned, agent.drawings, agentLockedTabs, agentScopes, agentConfirmWrites, scopedApproval, brushLimit]);

  useEffect(() => {
    if (!runtime || !settingsLoaded || !recoveryReady) return;
    const timer = window.setTimeout(() => {
      if (!closeState.current.finalizing) rememberSession();
    }, 350);
    return () => clearTimeout(timer);
  }, [state, settingsLoaded, recoveryScan, settings.recoveryIntervalSec, recoverySnapshots]);

  useEffect(() => {
    if (runtime) return scheduleRecovery(settings.recoveryIntervalSec, () => lifecycle.current.recoveryTick());
  }, [settings.recoveryIntervalSec]);

  useLayoutEffect(() => { performance.mark("pixelpen:editor-mounted"); }, []);
  useEffect(() => {
    if (!splashDone || !settingsLoaded || !launchReady || !recoveryReady || autoTourCheckedRef.current) return;
    autoTourCheckedRef.current = true;
    if (!settingsRef.current.onboardingCompleted && !workspace.current.activeTabId && !modal && !recoverySnapshots.length) {
      // Help may already have started a tour while the recovery scan was running.
      setTour(current => current ?? { tabId: "", firstRun: true });
    }
  }, [splashDone, settingsLoaded, launchReady, recoveryReady, modal, recoverySnapshots.length]);
  useLayoutEffect(() => {
    if (!tour || tourOpen) return;
    // An external or recovered tab can replace the home screen without a user choice.
    if (tour.firstRun && tabId !== externalTab.current && !active?.recovery && !resumeTargets.current.has(tabId)) finishTour();
    else setTour(null);
  }, [tour, tourOpen, tabId, active?.recovery]);

  function openTour() {
    setMenu(null);
    setPaletteOpen(false);
    setHistoryAnchor(null);
    // Remove the outgoing drawer before the tour measures the home cards or tool rail.
    closeHub();
    setHubMounted(false);
    setFocus(false);
    setTour({ tabId, firstRun: false });
  }

  function finishTour() {
    setTour(null);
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
  const playbackPresenter = useRef<ReturnType<typeof createPlaybackPresenter> | null>(null);
  const previewRate = useRef(1);
  useLayoutEffect(() => { previewRate.current = editor?.previewRate ?? 1; }, [editor?.previewRate]);
  const previewLoop = useMemo(() => resolvePreviewLoop(doc?.frames ?? [], editor?.previewLoop),
    [doc?.frames, editor?.previewLoop]);
  // Offer a newly authored tag for export without changing the actual playback mode.
  const [newTimelineTag, setNewTimelineTag] = useState<PixelDocument["tags"][number]>();
  useLayoutEffect(() => {
    if (newTimelineTag) setNewTimelineTag(undefined);
  }, [tabId, frameRange, frame, playing, editor?.timelineTag, editor?.previewLoop]);
  const playPlan = useMemo(() => {
    if (!doc || !playing) return;
    const selected = doc.tags.find(({ id }) => id === editor?.timelineTag);
    const plays = selected ? doc.metadata.tagPlays?.[selected.id] : doc.metadata.animationPlays;
    return createPlaybackPlan(doc.frames, previewLoop ?? selected, previewLoop ? undefined : plays);
  }, [playing, doc?.frames, doc?.tags, doc?.metadata.tagPlays, doc?.metadata.animationPlays, editor?.timelineTag, previewLoop]);
  useLayoutEffect(() => {
    if (!playPlan) return;
    const presenter = createPlaybackPresenter(playPlan, (index, step) => {
      playStep.current = step;
      changeCell(index, undefined, tabId, false);
    }, () => setPlaying(false));
    playbackPresenter.current = presenter;
    return () => { presenter.dispose(); playbackPresenter.current = null; };
  }, [playPlan, tabId]);
  useEffect(() => {
    setDroppedFrames(0);
    const presenter = playbackPresenter.current;
    if (!playPlan || !presenter) return;
    return startPlayback(playPlan, {
      rate: () => previewRate.current,
      onDrop: count => setDroppedFrames(total => total + count),
      onFrame: presenter.onFrame,
      onFinish: presenter.onFinish,
    });
  }, [playPlan, tabId]);
  useEffect(() => {
    // Starting the timeline selects its first frame synchronously. Wait until
    // the animation really advances before offering to share a frame.
    if (practiceStep === "play" && playing && variant && playStep.current > 0) {
      setPractice(current => current?.tabId === tabId ? { ...current, playedSkin: variant } : current);
    }
  }, [practiceStep, playing, variant, tabId, frame]);

  const referenceCache = useRef(new Map<string, Promise<Result<RgbaImage>>>());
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
    const current = new Map<string, Promise<Result<RgbaImage>>>();
    referenceCache.current = current;
    let disposed = false;
    const read = referenced.map(async (path) => {
      const relative = !/^(?:[a-z]:[\\/]|[\\/]|data:)/i.test(path);
      const resolved = relative && active?.path ? active.path.slice(0, -basename(active.path).length) + path : path;
      const requested = previous.get(resolved) ?? imageReference(resolved);
      current.set(resolved, requested);
      try {
        const image = await requested;
        if (image.ok) return [path, image.value] as const;
        current.delete(resolved);
        if (!disposed) recordDiagnostic("reference.load", image.error, active?.id);
        return null;
      }
      catch (error) { recordDiagnostic("reference.load", error, active?.id); current.delete(resolved); return null; }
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
      if (!mountedRef.current || closeState.current.finalizing || !tab(id) || agent.current(id)) return;
      const data = canvas.toDataURL("image/png");
      lifecycle.current.editDocument((doc) => {
        const scale = Math.min(1, doc.width / width, doc.height / height);
        return tryAddReferenceLayer(doc, { path: data, x: 0, y: 0, scale, opacity: 40 }, Array.from(file.name).slice(0, 128).join(""));
      }, id);
    }).catch(error => { if (mountedRef.current) lifecycle.current.fail(error); });
  }

  const rawDoc = spriteBase ?? active?.doc;
  const floatSplit = useMemo(() => {
    const target = floating?.target;
    if (rawDoc?.material3d && target?.layerId && target.celId) {
      return splitMaterialSelection(rawDoc, target.layerId, target.celId);
    }
  }, [rawDoc, floating?.target]);
  const floatDraft = useMemo(() => {
    if (!doc || !floating || floating.target.pixels.length !== doc.width * doc.height * 4) return;
    return previewFloating(floating.target.pixels, doc.width, doc.height, floating.image, { cut: floating.cut });
  }, [floating?.target, floating?.image, floating?.cut, doc?.width, doc?.height]);
  const visual: StrokeDraft | null = draft ?? (floating && floatDraft ? { target: floating.target, pixels: floatDraft } : null);
  const hasFrameCels = Boolean(rawDoc && Object.keys(rawDoc.frames[frame].cels).length);
  const shouldPrepareStroke = hasFrameCels || visual !== null;
  const strokeLayer = target?.layerId;
  const framePool = useMemo(() => createFramePool(), [tabId]);
  useEffect(() => () => framePool.dispose(), [framePool]);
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
  // Attach bucket coverage to the committed undo step. A discarded redo branch
  // can then release it, and selecting a tool never advances the lesson.
  const heartFills = useMemo(() => new WeakMap<HistoryEntry, {
    frameId: string; layerId: string; merged: boolean; cells: number[];
  }>(), [practice?.tabId]);
  const heartSample = brushLibrary.tools.fill?.sampleMerged || !target?.layerId ? basePixels : target.pixels;
  function paintCanvas(paint: PaintTarget, pixels: Pixels, dirty?: Rect, color?: string) {
    if (!commitPaint(paint, pixels, tabId, dirty, color)) return;
    if (!heart || tool !== "fill" || !paint.layerId || doc?.width !== HEART_SIDE || doc.height !== HEART_SIDE) return;
    const history = tab(tabId)?.history;
    const entry = history?.entries[history.undoDepth - 1];
    if (!entry || history.point === active?.history.point) return;
    const cells: number[] = [];
    for (let i = 0; i < HEART_SIDE * HEART_SIDE; i++) {
      const alpha = i * 4 + 3;
      if (!paint.pixels[alpha] && !heartSample[alpha] && pixels[alpha]) cells.push(i);
    }
    if (cells.length) heartFills.set(entry, { frameId: paint.frameId, layerId: paint.layerId, merged: brush.sampleMerged, cells });
  }
  const heartGuide = useMemo(() => {
    if (!heart || !doc || !active) return;
    const { entries, undoDepth } = active.history;
    for (let i = undoDepth - 1; i >= 0; i--) {
      const fill = heartFills.get(entries[i]);
      if (fill && fill.frameId === target?.frameId && fill.layerId === target.layerId) {
        if (fill.merged && fill.cells.some(cell => !target.pixels[cell * 4 + 3])) break;
        const result = heartProgress(fill.merged ? basePixels : target.pixels, doc.width, doc.height, fill.cells);
        // A spill prompts Undo, which must still target that exact fill.
        if (result.state === "filled" || (result.state === "spill" && i === undoDepth - 1)) return result;
        break;
      }
    }
    return heartProgress(heartSample, doc.width, doc.height);
  }, [heart, doc, active?.history, target, basePixels, heartSample, heartFills]);
  const hasHeartPractice = Boolean(practice?.heart);
  const heartFilledPreview = Boolean(
    heartGuide && (
      heartGuide.state === "filled" || heartGuide.state === "custom"
      || heartGuide.state === "spill" || (heartGuide.state === "closed" && tool === "fill")
    ),
  );
  const practiceRefImage = useMemo(() => hasHeartPractice
    ? heartReferenceImage(heartFilledPreview, label("心形参考 · 11×11", "Heart · 11×11"))
    : null,
  [hasHeartPractice, heartFilledPreview, settings.locale]);
  const [presetView, setPresetView] = useState<"original" | "mirrored" | null>(null);
  const referenceCell = presetView && heartGuide && (heartGuide.state === "blank" || heartGuide.state === "open")
    ? nextHeartCell(heartSample, presetView === "mirrored") : undefined;
  function setRefBoardOpen(open: boolean) {
    if (!heart) { setRegularBoardOpen(open); return; }
    setPractice(current => current?.tabId === tabId && current.heart
      ? { ...current, heart: { ...current.heart, referenceOpen: open } } : current);
  }
  const practiceExport = practiceStep === "export" || heartGuide?.state === "filled" || heartGuide?.state === "custom";
  const baseVisual = useMemo(() => preparedStroke?.visual?.base.pixels ?? (rawDoc && refImages?.size
    ? compositeFrame(rawDoc, frame, { variantId: variant, referenceImages: refImages }) : basePixels),
  [preparedStroke, rawDoc, frame, variant, refImages, basePixels]);
  const thumbnailSource = useMemo(() => rawDoc && hasFrameCels
    ? frameThumbnailSource(rawDoc, frame, variant, basePixels) : undefined,
  [rawDoc, frame, variant, hasFrameCels, basePixels]);
  const rendered = useMemo<{ pixels: Pixels; diffuse: Pixels; unskinned?: () => Pixels; preview?: StrokePreview; patch?: ArtworkPatch }>(() => {
    if (!rawDoc) return { pixels: blank, diffuse: blank };
    const frameId = rawDoc.frames[frame].id;
    const overlay = visual && visual.target.layerId !== null && visual.target.frameId === frameId ? visual : null;
    const split = overlay && overlay.target === floating?.target ? floatSplit : undefined;
    // Both skin passes must see the same stroke, linked cels and opacity drafts.
    const draftInputs = () => {
      let renderingDoc = documentDraft ?? rawDoc;
      if (opacityDraft) renderingDoc = { ...renderingDoc, layers: rawDoc.layers.map((layer) => layer.id === opacityDraft.id
        ? { ...layer, opacity: opacityDraft.opacity } : layer) };
      if (overlay?.target.celId) {
        const celStore = new Map(rawDoc.celStore);
        celStore.set(split?.celId ?? overlay.target.celId, overlay.pixels);
        renderingDoc = { ...renderingDoc, frames: split?.frames ?? renderingDoc.frames, celStore };
      }
      const staged = overlay && !overlay.target.celId ? { layerId: overlay.target.layerId!, pixels: overlay.pixels, frameIndex: frame } : undefined;
      return { renderingDoc, staged };
    };
    const unskinned = () => {
      const { renderingDoc, staged } = draftInputs();
      return compositeFrame(renderingDoc, frame, { forExport: true, draft: staged });
    };
    if (!documentDraft && !opacityDraft && !referenceDraft) {
      if (!overlay) return { pixels: baseVisual, diffuse: basePixels, patch: preparedStroke?.patch };
      // The cached stroke replaces every layer linked to the original cel.
      if (!split && preparedStroke && overlay.target.layerId === preparedStroke.layerId) {
        const previous = precedingPreview.current?.cache === preparedStroke && precedingPreview.current.target === overlay.target
          ? precedingPreview.current : null;
        const source = previous?.diffuse.source ?? overlay.target.pixels;
        const dirty = overlay.previous === source ? overlay.dirty : undefined;
        const diffuse = preparedStroke.diffuse.render(overlay.pixels, previous?.diffuse, dirty);
        const withRefs = preparedStroke.visual?.render(overlay.pixels, previous?.visual, dirty);
        return { pixels: (withRefs ?? diffuse).pixels, diffuse: diffuse.pixels, unskinned,
          preview: { cache: preparedStroke, target: overlay.target, diffuse, visual: withRefs },
          patch: { previous: (previous?.visual ?? previous?.diffuse)?.pixels ?? baseVisual, regions: (withRefs ?? diffuse).regions } };
      }
    }
    const { renderingDoc, staged } = draftInputs();
    const options = { variantId: variant, draft: staged };
    const diffuse = overlay || documentDraft || opacityDraft ? compositeFrame(renderingDoc, frame, { ...options, forExport: true }) : basePixels;
    const withReferenceDraft = referenceDraft && refImages?.size
      ? transformReferenceLayer(renderingDoc, referenceDraft.id, { x: referenceDraft.x, y: referenceDraft.y }) : renderingDoc;
    const pixels = refImages?.size ? compositeFrame(withReferenceDraft, frame, { ...options, referenceImages: refImages }) : diffuse;
    return { pixels, diffuse, unskinned };
  }, [rawDoc, frame, variant, blank, visual?.target, visual?.pixels, visual?.dirty, visual?.previous, documentDraft, opacityDraft,
    referenceDraft, refImages, basePixels, baseVisual, preparedStroke, floatSplit, floating?.target]);
  useLayoutEffect(() => {
    precedingPreview.current = rendered.preview ?? null;
    if (committedStroke.current?.doc === rawDoc) committedStroke.current = null;
  }, [rawDoc, rendered]);

  const requestedScene = canLight && editor?.pbr && (lighting || (active?.splitView.enabled && active.splitView.lightingPreview))
    ? editor.pbr.scene : undefined;
  const agentInk = useAgentFrame(requestedScene ? drawing : undefined, doc, frame, variant);
  const lightingDoc = useMemo(() => !agentInk ? rawDoc : editing3D ? agentInk.doc : spriteBaseView(agentInk.doc),
    [rawDoc, agentInk, editing3D]);
  // 3D maps are always +Y. The source convention only applies to sprite tracks.
  const sourceInvertY = !editing3D && !!lightingDoc && projectNormalInvertY(lightingDoc);
  const lightingScene = useMemo(() => requestedScene && sceneForNormalSource(requestedScene, sourceInvertY),
    [requestedScene, sourceInvertY]);
  const needsSurface = editing3D && (!!lightingScene || (editChannel === "normal" && materialDisplay !== "channel"));
  const readSurface = useMemo(() => needsSurface && rawDoc
    ? createMaterialPreviewReader(reliefSettings ? { ...rawDoc, material3d: reliefSettings } : rawDoc, layer, variant) : undefined,
    [needsSurface, rawDoc, layer, variant, reliefSettings]);
  const surfaceFrame = useMemo(() => {
    if (!readSurface || !doc) return;
    // Agent playback can advance in place. Use the matching draft frame from
    // useAgentFrame and never put its mutable pixels in the playback cache.
    if (agentInk) return materialPreviewFrame({ ...agentInk.doc, activeFrame: agentInk.frame }, activeLayer?.id, undefined, variant);
    return visual?.target.frameId === doc.frames[frame].id
      ? readSurface(frame, visual.target.layerId ?? undefined, visual.pixels) : readSurface(frame);
  }, [readSurface, doc, frame, agentInk, activeLayer, variant, visual?.target, visual?.pixels]);
  const lightingInk = useMemo(() => {
    if (!agentInk || !lightingDoc) return null;
    const pixels = surfaceFrame?.diffuse ?? (lightingDoc === agentInk.doc ? agentInk.pixels
      : compositeFrame(lightingDoc, agentInk.frame, { forExport: true, variantId: variant }));
    return { ...agentInk, doc: lightingDoc, pixels };
  }, [agentInk, lightingDoc, surfaceFrame, variant]);
  const rawMaterialFrame = useMemo(() => {
    if (!rawDoc) return null;
    if (surfaceFrame) return surfaceFrame;
    if (lightingInk) return readMaterialFrame(lightingInk.doc, lightingInk.frame, lightingInk.pixels);
    const result = readMaterialFrame(rawDoc, frame, rendered.diffuse);
    return visual?.target.channel && visual.target.frameId === rawDoc.frames[frame].id
      ? { ...result, [visual.target.channel]: visual.pixels } : result;
  }, [rawDoc, frame, rendered.diffuse, visual?.target, visual?.pixels, lightingInk, surfaceFrame]);
  const hasLighting = !!lightingScene;
  // Surface emission already has the skinned base's coverage.
  const needsOriginal = useMemo(() => hasLighting && !editing3D && !!lightingDoc && needsEmissionFade(
    lightingDoc, variant, rawMaterialFrame?.emission ?? null,
  ), [hasLighting, editing3D, lightingDoc, variant, rawMaterialFrame?.emission]);
  const originalDiffuse = useMemo(() => {
    if (!needsOriginal || !lightingDoc) return;
    if (!lightingInk && rendered.unskinned) return rendered.unskinned();
    return compositeFrame(lightingDoc, lightingInk?.frame ?? frame, { forExport: true });
  }, [needsOriginal, lightingDoc, lightingInk, frame, rendered.unskinned]);
  const materialFrame = useMemo(() => rawMaterialFrame && originalDiffuse
    ? fadeSkinEmission(rawMaterialFrame, originalDiffuse) : rawMaterialFrame, [rawMaterialFrame, originalDiffuse]);
  const lightInput = normalTrial.active
    ? materialFrame && normalTrial.pixels ? { ...materialFrame, normal: normalTrial.pixels } : null
    : materialFrame;
  const cacheLighting = !!playPlan && !normalTrial.active && !drawing && !visual && !documentDraft && !opacityDraft;
  // Linked cels can change writability and replace the sprite stroke cache on
  // every step. The 3D light pass reads only its own immutable material inputs.
  const spriteFrames = readSurface ? null : frameCache;
  const playbackLights = useMemo(() => cacheLighting && rawDoc && lightingScene
    ? createPlaybackLighting(rawDoc, variant, lightingScene, spriteFrames, readSurface) : null,
  [cacheLighting, rawDoc, variant, lightingScene, spriteFrames, readSurface, tabId, playPlan]);
  const { lit, error: lightingError, preview: lightRenderer, pending: lightingPending, exactPixels } = usePbrPixels(
    lightInput, doc?.width ?? 1, doc?.height ?? 1, lightingScene,
    tabId, doc?.frames[frame].id, variant, editor?.pbr?.preset === "", playbackLights?.get(frame));
  useLayoutEffect(() => {
    if (playbackLights && exactPixels) playbackLights.remember(frame, exactPixels);
  }, [playbackLights, frame, exactPixels]);
  const prepareLitFrame = useMemo(() => playbackLights && lightRenderer
    ? (index: number) => playbackLights.prepare(index, lightRenderer) : null, [playbackLights, lightRenderer]);
  useLayoutEffect(() => {
    playbackPresenter.current?.sync(frame, playbackLights && lightingPending ? "pending" : prepareLitFrame);
  }, [playPlan, tabId, frame, playbackLights, lightingPending, prepareLitFrame]);
  // Read access is independent of the writable target. A locked data map is
  // still its own image, never a palette-swapped composite of the artwork.
  const surfaceBytes = editing3D && onDataLayer && doc && activeLayer
    ? (visual?.target.layerId === activeLayer.id && visual.target.frameId === doc.frames[frame].id
      ? visual.pixels : target?.pixels ?? doc.celStore.get(doc.frames[frame].cels[activeLayer.id]) ?? blank)
    : null;
  const material = target?.channel ? rawMaterialFrame?.[target.channel] ?? target.pixels : surfaceBytes;
  // A paused sprite track can still be inspected. Do not enable it in the
  // renderer, include it in exports or hand a read-only buffer to the brush.
  const normalBytes = editChannel === "normal" && doc && !(pausedNormal && materialDisplay === "base")
    ? material ?? doc.celStore.get(doc.normalMap.cels[doc.frames[frame].id]) ?? blank : null;
  const normalBase = surfaceFrame?.diffuse ?? rendered.diffuse;
  const spriteRecolor = !!doc?.material3d && !editing3D && modal?.kind === "color";
  const normalDisplay = useMemo(() => editChannel === "normal" && !lighting && normalBytes && (!dialogPixels || spriteRecolor)
    ? normalCanvasPixels(materialDisplay, dialogPixels ?? normalBase, normalBytes) : undefined,
  [editChannel, lighting, materialDisplay, normalBase, normalBytes, dialogPixels, spriteRecolor]);
  const materialColor = !editing3D && editor?.pbr ? getPbrBrushColor(editor.pbr) : null;
  const scalarValue = materialScalar ? unpackRgba(parseColor(fg))[0] : 0;
  const brushFg = materialColor ? formatColor(packRgba(...materialColor))
    : materialScalar ? formatColor(packRgba(scalarValue, scalarValue, scalarValue, 255))
    : dataChannel === "normal" ? editor?.materialNormal ?? "#8080FF" : fg;
  const motionTarget = doc && editor?.motion.visible ? validateMotionTracking(doc, editor.motion).target : null;
  const motionRange = previewLoop ?? doc?.tags.find(({ id }) => id === editor?.timelineTag);
  const canvasOnion = useMemo(() => {
    if (!editor || editor.onionEnabled === onionHeld) return null;
    return editor.onion.wrap && motionRange ? { ...editor.onion, range: motionRange } : editor.onion;
  }, [editor?.onion, editor?.onionEnabled, onionHeld, motionRange]);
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
    lighting, !!target?.channel);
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
  const colorPreviewSource = useMemo(() => spriteRecolor && spriteDoc && previewSource
    ? { ...previewSource, doc: visibleRecolorView(spriteDoc) } : previewSource, [previewSource, spriteDoc, spriteRecolor]);
  const displayPixels = dialogPixels ?? surfaceBytes ?? (rendered.pixels === blank ? null : rendered.pixels);

  // Popup callbacks can outlive the frame on which the menu was opened.
  function checkPixelCommand() {
    if (!active || currentChannel.current === null) return false;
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

  // A stamp box isn't a selection. Falling back to the full canvas would erase the layer.
  const canRemovePixels = !!target && !target.alphaLock && !takingStamp;
  const removalToken = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    // Invalidate a pending native cut even if capture ends before the clipboard write returns.
    removalToken.current = canRemovePixels ? Symbol() : null;
  }, [canRemovePixels]);

  const internalClipboard = useRef<{
    current: (RgbaImage & { mask: Uint8Array }) | null;
    read?: symbol;
  }>({ current: null }).current;
  // A later read or leaving this edit invalidates the reply, even after returning to the same frame.
  useLayoutEffect(() => () => { internalClipboard.read = undefined; },
    [internalClipboard, tabId, target, selection, floating, pendingModal]);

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
    const token = removalToken.current;
    if ((cut && !token) || !checkPixelCommand()) return;
    const current = floatRef.current, id = tabId;
    // Only a floating transform can grow beyond the raster canvas limit. Keep ordinary copies exportable.
    if (cut && current && (!validSide(current.image.bounds.w) || !validSide(current.image.bounds.h))) {
      tell(label("浮动选区超过 1024 × 1024 像素，无法粘贴。请缩小后再剪切。",
        "This selection exceeds the 1024 × 1024 paste limit. Resize it before cutting."), false, { tabId: id, whileFloating: true });
      return;
    }
    // End the drag being cut. A new drag owns the float even before its first move.
    if (cut && current && view.current?.hasPendingEdit?.()) view.current.settle("pointer");
    const source = clipboardImage();
    const expected = tab();
    if (!source || !expected || expected.id !== id || (cut && source.target.alphaLock)) return;
    const { image, target: paint } = source;
    const { w: width, h: height } = image.bounds;
    internalClipboard.read = undefined;
    const copied = { pixels: image.pixels, mask: image.mask, width, height };
    internalClipboard.current = copied;
    void (async () => {
      if (runtime) await writePixels(image.pixels, width, height);
      // A new stroke can still be using the source buffer before its revision changes.
      if (cut && (token !== removalToken.current || internalClipboard.current !== copied
        || !matchesEditTarget(tab(), expected) || currentChannel.current !== paintChannel
        || view.current?.pendingSelection?.() || view.current?.hasPendingEdit?.()
        || !removeClipboardSource(source, paint, current, id))) {
        tell(label("目标已变化或受保护，已复制像素，未移除原图。", "The target changed or is protected. Pixels were copied and the original was kept."), true, { tabId: id });
        return;
      }
      tell(cut ? label("已剪切像素", "Cut pixels") : label("已复制像素", "Copied pixels"), false, { tabId: id });
    })().catch(error => tell(error, true, { tabId: id }));
  }

  function clearPixels() {
    if (!removalToken.current || !checkPixelCommand()) return;
    const source = clipboardImage();
    if (source) removeClipboardSource(source, source.target, floatRef.current, tabId);
  }

  function paste() {
    if (!target || target.alphaLock || !checkPixelCommand()) return;
    const expected = tab(), pending = floatRef.current, input = view.current?.pendingInput?.();
    if (!expected || expected.id !== tabId) return;
    const request = Symbol(), copied = internalClipboard.current;
    internalClipboard.read = request;

    const destination = () => {
      const latest = tab();
      if (!latest || latest.id !== tabId) return;
      const doc = currentDoc(latest);
      if (doc.width * doc.height * 4 !== blank.length) return;
      const paint = paintTargetFor(doc, paintChannel, blank);
      if (!paint || paint.alphaLock || paint.frameId !== target.frameId || paint.layerId !== target.layerId) return;
      return { doc, paint, box: latest.selection?.bounds };
    };
    const place = (data: RgbaImage) => {
      let current = destination();
      if (!current) return;
      // Landing can replace a cel and its selection. Resolve both again after the original edit.
      if (pending || input) {
        if (!settle()) return;
        current = destination();
        if (!current) return;
      }
      const { doc, paint, box } = current;
      const origin = box?.w ? { x: box.x, y: box.y } : {
        x: Math.floor((doc.width - data.width) / 2), y: Math.floor((doc.height - data.height) / 2) };
      const image = createFloatingSelection(data.pixels, data.width, data.height, origin);
      // Native clipboards return RGBA only. Restore coverage only for an exact match.
      if (copied && copied.width === data.width && copied.height === data.height
        && samePixelBuffer(copied.pixels, data.pixels)) image.mask = copied.mask;
      setPlaying(false);
      setFloat({ image, target: paint, cut: null });
      view.current?.focus();
    };

    const stillWanted = () => internalClipboard.read === request && matchesEditTarget(tab(), expected)
      && currentChannel.current === paintChannel && floatRef.current === pending && !modalRef.current
      && view.current?.pendingInput?.() === input
      && (!!input || (!view.current?.hasPendingEdit?.() && !view.current?.pendingSelection?.()));
    void (async () => {
      let data: RgbaImage | null = copied;
      if (runtime) {
        try { data = await readPixels(); } catch (error) {
          if (!stillWanted() || toAppError(error, "IO").kind === "cancelled") return;
          if (!data) { tell(error, true, { tabId, whileFloating: !!pending }); return; }
          recordDiagnostic("clipboard.useLocal", error, tabId);
        }
      }
      if (!data || !stillWanted()) return;
      if (!validSide(data.width) || !validSide(data.height) || data.pixels.length !== data.width * data.height * 4) {
        tell(label("剪贴板图像无效或超过 1024 × 1024 像素。", "Invalid clipboard image or image exceeds 1024 × 1024 pixels."),
          true, { tabId, whileFloating: !!pending });
        return;
      }
      place(data);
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
    if (channel === null) return;
    const pixels = channel !== "diffuse" ? pixelsForFrame(doc, frameId, null, channel).buffer ?? blank
      : layer.kind === "raster" ? pixelsForFrame(doc, frameId, layer.id).buffer ?? blank
      : compositeFrame(doc, doc.activeFrame, { forExport: true });
    const requested = tryParseColor(color);
    if (requested === undefined) { tell(label("颜色无效。", "Invalid color."), true); return; }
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
      const issue = paletteSlotIssue(index, doc.palette.length);
      if (issue) return { ok: false, error: issue };
      const skin = doc.paletteVariants.find(({ id }) => id === variant);
      if (skin) {
        const picked = tryParseColor(color);
        if (picked === undefined) return { ok: false, error: new AppError("INVALID_INPUT", label("颜色无效。", "Invalid color.")) };
        const colors = doc.palette.map((value, slot) => slot === index ? formatColor(picked) : skin.colors[slot] ?? value);
        return tryUpsertPaletteVariant(doc, { ...skin, colors });
      }
      if (!doRemap) return trySetPaletteColor(doc, index, color);
      // Pick the same channel as the preview, but keep the actual 3D selection and visibility.
      const view = doc.material3d && !editing3D ? visibleRecolorView(spriteBaseView(doc)) : doc;
      const change = tryLiveRecolor(view, index, color, scope);
      if (!change.ok) return change;
      return change.value ? applyCommand(doc, change.value, "after") : doc;
    }, tabId, doRemap ? label("调色板联动改色", "Live palette recolor") : undefined, reportSkinSlots);
  }

  function appendLayer(group = false) {
    if (tab()?.id !== tabId || !settle()) return;
    editDocument((doc) => {
      const selected = doc.layers[doc.activeLayer];
      const placement = { parentId: selected.kind === "group" ? selected.id : selected.parentId };
      return group
        ? tryAddGroup(doc, label("新建图层组", "New group"), placement)
        : tryAddLayer(doc, label("新建图层", "New layer"), placement);
    });
  }

  function flattenImage() {
    editDocument((doc) => tryFlattenAll(doc, label("拼合图像", "Flattened image")), tabId, label("拼合图像", "Flatten image"),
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
      editDocument(base => tryToggleClippingMask(base, layerId), tabId, label("剪贴蒙版", "Clipping mask"));
      return;
    }
    if (command === "merge") {
      editDocument(base => tryMergeDown(base, layerId), tabId, label("向下合并", "Merge down"), next => reportSkinSlots(next));
      return;
    }
    if (command === "visible") {
      editDocument(base => tryMergeVisible(base, label("合并可见图层", "Merged layers")), tabId, label("合并可见图层", "Merge visible"),
        next => reportSkinSlots(next));
      return;
    }
    const { hiddenCount } = artMergePlan(snapshot.doc.layers, true, snapshot.doc.material3d);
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
      const oriented = tryOrientCanvasCels(doc, degrees);
      if (!oriented.ok) return oriented;
      const { source, buffers } = oriented.value;
      return canvasDocument(source, rotated ? height : width, rotated ? width : height, op, buffers);
    });
    if (applied) setSelection(null);
  }

  function resize(width: number, height: number, anchor: Point) {
    if (!settle()) return false;
    return editDocument((doc) => {
      if (width === doc.width && height === doc.height) return doc;
      const budget = checkCanvasBudget(width, height, doc);
      if (!budget.ok) return budget;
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
    if (kind !== "scale" && kind !== "template") setModal(null);
    if (kind === "template") {
      try {
        const template = tryCreateAutoTileTemplate(mode === "blob47" ? "blob47" : "blob16", a);
        if (!template.ok) { fail(template.error); return; }
        addTemplate(template.value.doc, "autotile");
      }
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
      const budget = checkCanvasBudget(w, h, doc);
      if (!budget.ok) return budget;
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
    const targets = rasterTargets(input, scope, filterAccess(kind, values?.mode), "filter");
    const { ids, skipped } = targets;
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
    const reportFilter = (error: unknown) => tell(error, true, { tabId: item.id, source: "filter" });
    const apply = (output: Pixels[]) => {
      if (createCel) return editDocument(doc => {
        const next = writeRasterCels(doc, [{ frameIndex: input.activeFrame, layerId: layer.id, pixels: output[0] }]);
        if (next === doc) return { ok: false, error: new AppError("EDIT_REJECTED",
          label("无法创建模板，请检查图层锁定和工程像素上限。", "Could not create the template. Check layer locks and the project pixel limit.")) };
        return next;
      }, item.id, label("绘制等距模板", "Draw isometric template"), undefined, reportFilter);
      return editDocument(doc => tryFilteredDocument(doc, kind, targets, output), item.id,
        batchScope ? label("跨帧批量变换", "Batch cel transform") : undefined, undefined, reportFilter);
    };
    if (input.width * input.height * images.length < 65_536) {
      try {
        const batch = tryApplyRasterBatch(job, images);
        if (!batch.ok) { reportFilter(batch.error); return; }
        if (apply(batch.value)) resolveIssues(item.id, "filter");
      } catch (error) { reportFilter(error); }
      return;
    }
    const controller = new AbortController();
    setFilters(previous => new Map(previous).set(item.id, controller));
    setNotice(previous => previous?.tabId === item.id ? undefined : previous);
    void enqueueFile(item.id, async () => {
      const output = await tryRunRasterJob(job, images, controller.signal);
      if (controller.signal.aborted || (!output.ok && output.error.kind === "cancelled")) {
        tell(label("滤镜已取消", "Filter cancelled"), false, { tabId: item.id });
        return;
      }
      if (!output.ok) { reportFilter(output.error); return; }
      // A new stroke can still have the original revision. Never settle it from a worker reply.
      if (tab(item.id)?.revision !== item.revision || manualEditPending(item.id)) {
        reportFilter(label("工程已变化，已保留新编辑。请重新应用滤镜。", "Project changed. Newer edits were kept. Reapply the filter."));
        return;
      }
      if (apply(output.value)) {
        resolveIssues(item.id, "filter");
        tell(label("滤镜处理完成", "Filter applied"), false, { tabId: item.id });
      }
    }).catch(error => {
      if (controller.signal.aborted) tell(label("滤镜已取消", "Filter cancelled"), false, { tabId: item.id });
      else reportFilter(error);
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
    if (!doc || !editor || !canLight) return;
    const pbr = editor.pbr ?? createPbrLightingView(doc.width, doc.height);
    normalTrial.setActive(false);
    patchEditor({ pbr: { ...pbr, previewLighting: !lighting } });
  }

  function selectEditChannel(key: EditChannel) {
    if (!doc || !editor || !lightView) return;
    if (editing3D && doc.material3d) {
      if (key !== "specular") selectMaterialSource(key === "diffuse" ? "base" : key);
    } else if (key === "diffuse" || key === "normal" || key === "emission" || key === "specular") {
      if (!settle()) return;
      normalTrial.setActive(false);
      if (key === "diffuse" && onDataLayer) {
        setPlaying(false);
        if (!activateMaterialLayer("base", tabId, label("切换到底色", "Switch to base color"))) return;
        patchEditor({ layerSelection: undefined, solo: null });
      }
      patchEditor({ pbr: { ...lightView, channel: key } });
    }
  }

  function openMaterialEditor(key?: EditChannel) {
    if (!doc || !editor) return;
    if (key) selectEditChannel(key);
    setFocus(false);
    setHubOpen(false);
    patchEditor({ inspector: "light" });
  }

  function switchMaterialWorkspace(spriteLighting: boolean) {
    if (!lightView || !settle()) return;
    normalTrial.setActive(false);
    // Enter a dedicated sprite track while a 3D data layer is selected. Merely switching
    // workspaces must not change layer visibility, the export source, or either normal map.
    const channel = spriteLighting && onDataLayer ? dataChannel === "emission" ? "emission" : "normal" : "diffuse";
    patchEditor({ spriteLighting, inspector: "light", pbr: { ...lightView, channel, previewLighting: false } });
  }

  function setMaterialDisplay(display: MaterialDisplay) {
    if (!lightView || !settle()) return;
    normalTrial.setActive(false);
    const preference = display === "lit" ? {} : editing3D ? { surfaceDisplay: display }
      : { materialDisplay: display, inspectPausedNormalsAt: pausedNormal ? active?.revision : undefined };
    patchEditor({ ...preference,
      pbr: { ...lightView, previewLighting: display === "lit" } });
  }

  function setNormalBrush(mode: NormalBrushMode) {
    if (!doc || editChannel !== "normal" || normalTrial.active || !settle()) return;
    if (!editing3D && !materialChannelEnabled(doc, "normal")) {
      if (!canLight || !editDocument(d => setMaterialChannelEnabled(d, "normal", true),
        tabId, label("启用法线", "Enable normals"))) return;
    }
    setPlaying(false);
    if (tool !== "brush") pickTool("pencil");
    patchEditor({ normalBrush: mode, ...(!editing3D && !editor?.materialDisplay &&
      !doc.normalMap.cels[doc.frames[frame].id] && { materialDisplay: "overlay" as const }) });
  }

  function selectInspector(inspector: InspectorTab) {
    if (!doc || !editor) return;
    if (inspector !== "light" && editor.pbr && editor.pbr.channel !== "diffuse" && !settle()) return;
    // Panel loading must never navigate a second time or interrupt a later rename.
    if (inspector === "light" && !editor.pbr) {
      patchEditor({ inspector, pbr: createPbrLightingView(doc.width, doc.height) });
    } else patchEditor({ inspector });
  }

  const splitDrag = useRef<{ pointerId: number; ratio: number } | null>(null);
  useLayoutEffect(() => { splitDrag.current = null; }, [tabId, active?.splitView.enabled]);
  function finishSplitDrag(divider: HTMLDivElement, pointerId: number, cancel: boolean) {
    const drag = splitDrag.current;
    if (!drag || drag.pointerId !== pointerId) return;
    splitDrag.current = null;
    if (divider.hasPointerCapture(pointerId)) divider.releasePointerCapture(pointerId);
    if (cancel && active && active.splitView.ratio !== drag.ratio) changeSplit({ ...active.splitView, ratio: drag.ratio });
  }
  function changeSplit(splitView: SplitView) {
    // Transfer focus before removing its owner. The main viewport stays mounted.
    if (!splitView.enabled && canvasLayout.panes.current?.querySelector(".pp-split:focus-within, .split-divider:focus")) {
      view.current?.focus();
    }
    if (!canLight && splitView.lightingPreview) splitView = { ...splitView, lightingPreview: false };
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
    if (!runtime) {
      tell(label("请在 PixelPen 桌面窗口选择目录。", "Choose the folder in the PixelPen desktop app."));
      return null;
    }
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
    let id = sourceId;
    if (!id) {
      const opened = await openFile(path, undefined, { stillWanted })
        .catch(error => ({ ok: false as const, error: toAppError(error, "IO") }));
      if (!opened.ok) {
        if (stillWanted()) { reportOpenFailure({ path }, opened.error); setHubOpen(false); }
        return;
      }
      id = opened.value;
    }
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
    setMacro({ action: action ?? macroLibrary.saved[0] ?? groups[1].actions[0], tabId });
  }

  function storeActions(next: MacroLibrary): Result<void> {
    try { localStorage.setItem(macroKey, JSON.stringify(next)); }
    catch (cause) {
      recordDiagnostic("macro.libraryWrite", cause, null);
      return { ok: false, error: new AppError("IO", label("无法写入本机动作库，请检查存储空间。", "Unable to save the library. Check available storage."), { cause }) };
    }
    setMacroLibrary(next);
    return { ok: true, value: undefined };
  }

  async function saveMacroFile(definition: bridge.MacroDef): Promise<Result<boolean>> {
    const title = label("导出动作宏", "Export macro");
    const name = definition.name.replace(/\.pxmacro\.json$/i, "").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[.\s]+$/, "");
    const path = await choose(() => saveDialog({ title, defaultPath: (name || "PixelPen") + MACRO_FILE_SUFFIX,
      filters: [{ name: label("PixelPen 动作宏", "PixelPen macro"), extensions: ["json"] }] }));
    if (!path) return { ok: true, value: false };
    if (!path.toLowerCase().endsWith(MACRO_FILE_SUFFIX)) {
      return { ok: false, error: new AppError("INVALID_INPUT", label("请使用 .pxmacro.json 扩展名。", "Use the .pxmacro.json extension.")) };
    }
    try { await bridge.saveMacroFile(path, definition); }
    catch (cause) {
      recordDiagnostic("macro.export", cause, null);
      const error = toAppError(cause, "IO");
      return { ok: false, error: new AppError(error.code, errorMessage(error), { cause }) };
    }
    return { ok: true, value: true };
  }

  function quickMacro(action: bridge.MacroDef) {
    if (tab()?.id !== tabId || closeState.current.quitting || !settle()) return;
    const item = tab(tabId);
    if (!item || (item.doc.material3d && generatesNormals(action))) return;
    setPlaying(false);
    setSpace(false);
    // Settling a stroke can create the first hand-painted normal on this tab.
    if (writesFiles(action) || normalMacroReview(item.doc, action)) { setMacro({ action, tabId }); return; }
    void macros.runCurrent(item, doc, action).then(result => {
      if (result.ok) tell(action.name + label(" · 已运行", " · Complete"), false, { tabId });
      else tell(result.error, true, { tabId });
    });
  }

  // Native success covers all profiles. A sync followed by more transforms
  // exported an intermediate image, not necessarily the revision now visible.
  function recordMacroSync(definition: bridge.MacroDef, applied: DocTab, exported: PixelDocument) {
    if (definition.steps.at(-1)?.kind !== "syncAllProfiles" || !exported.exportProfiles.length) return;
    recordSync(applied, exported, exported.exportProfiles.map(profile => ({
      profileId: profile.id, profileName: profile.name, success: true, error: null,
    })));
  }

  function invalidateMacroSync(id: string) {
    // The macro publishes every preset. Keep outstanding retry ownership and
    // the running state, but no previous revision can vouch for these files.
    setSync(previous => previous[id] ? { ...previous, [id]: { ...previous[id], revisions: {} } } : previous);
    setNotice(previous => previous?.tabId === id ? undefined : previous);
  }

  const macros = createMacroRunner({
    workspace, tab, currentDoc, matchesEditTarget, enqueueFile, label, bridge, errorMessage, editDocument,
    updateWorkspace, flagConflict, recordMacroSync, invalidateMacroSync, resolveReload: id => resolveIssues(id, "reload"),
    busy: id => manualEditPending(id) || !!agent.current(id),
  });

  function runCurrentMacro(definition: bridge.MacroDef, preview?: PixelDocument, approval?: NormalMacroApproval) {
    const item = writesFiles(definition) || preview || approval ? active : tab(tabId);
    return macros.runCurrent(item, doc, definition, preview, approval);
  }

  async function runFolderMacro(root: string, definition: bridge.MacroDef, reviewed: bridge.FolderMacroEntry[], signal: AbortSignal) {
    const result = await macros.runFolder(root, definition, reviewed, signal);
    if (result.ok && hub.root === root) void scanProject(root);
    return result;
  }

  function captureStamp(box?: Rect) {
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
    if (!box && !item.selection) {
      if (!doc || item.activeFrame !== frame || item.activeLayer !== layer) return;
      // Settling a stroke or curve replaces the document. Otherwise keep the memoized frame/layer view.
      const settled = item.doc === active?.doc ? doc : item.doc;
      setStampRequest({ tabId, doc: settled, editing3D, channel: editChannel, tool });
      view.current?.focus();
      return;
    }
    let next: CapturedCustomBrush | null;
    try {
      const job = agent.current(tabId);
      const source = currentDoc(item);
      const live = job ? agentStampSource(job, source) : source;
      if (!live) {
        tell(label("Agent 预览中没有可取样的当前帧或图层。", "The current frame or layer is unavailable in the Agent preview."));
        return;
      }
      const frameId = live.frames[live.activeFrame].id, layer = live.layers[live.activeLayer];
      // Read raw material bytes even when the track is paused or its raster is locked.
      const pixels = paintChannel !== "diffuse" ? pixelsForFrame(live, frameId, null, paintChannel).buffer ?? blank
        : editChannel !== "diffuse" || (job && layer.kind === "raster") ? pixelsForFrame(live, frameId, layer.id).buffer ?? blank
        : paintTargetFor(live, paintChannel, blank)?.pixels
          ?? (!job && item.doc === active?.doc ? rendered.diffuse : compositeFrame(live, live.activeFrame, { variantId: variant, forExport: true }));
      const mask = box ? rectangleSelection(box, live.width, live.height) : item.selection;
      const captured = tryCaptureCustomBrush(pixels, live.width, live.height, mask);
      if (!captured.ok) { fail(captured.error); return; }
      next = captured.value;
    } catch (error) { fail(error); return; }
    if (!next) { tell(label("选区内没有可捕获的像素。", "No pixels to capture in the selection.")); return; }
    if (box) setStampRequest(null);
    setStamp(next);
    setSelection(null);
    pickTool("stamp");
  }

  function saveStamp(name: string, source?: StampInk, replaceId?: string, expected?: StampEntry, newId?: string) {
    const content = source ?? stamp;
    if (!content) return;
    const settings = brushLibrary.tools.stamp ?? initialBrush;
    const tintMode = source?.tintMode ?? settings.stampTint;
    const spacing = source?.spacing ?? settings.stampSpacing;
    const checked = validateStamp(content, spacing, tintMode);
    if (!checked.ok) { fail(checked.error); return; }
    const saved = editDocument((doc) => {
      const entries = doc.customBrushes ?? [];
      const previous = replaceId === undefined ? undefined : entries.find(entry => entry.id === replaceId);
      if (replaceId !== undefined) {
        // A clean project can reload from disk while the stamp editor keeps its draft.
        const pixels = previous && doc.celStore.get(previous.celId);
        const matches = (entry: StampEntry) => previous && pixels && previous.id === entry.id && previous.name === entry.name
          && previous.w === entry.w && previous.h === entry.h && previous.spacing === entry.spacing
          && previous.tintMode === entry.tintMode && samePixelBuffer(pixels, entry.pixels);
        if (!expected || !matches(expected)) return {
          ok: false, error: new AppError("REVISION_CONFLICT", label("原印章已修改或移除，请将草稿另存为副本。",
            "The original stamp changed or was removed. Save your draft as a copy.")),
        };
        if (matches({ ...content, id: replaceId, name, tintMode, spacing })) return doc;
      }
      if (!previous && entries.length >= MAX_CUSTOM_BRUSHES) return {
        ok: false, error: new AppError("LIMIT_EXCEEDED", label("印章笔刷已满，请先删除不用的笔刷。", "Stamp library full. Remove an unused stamp first.")),
      };
      const id = previous?.id ?? newId ?? crypto.randomUUID();
      // An imported stamp may share its backing cel with another stamp or a frame.
      const exclusive = previous && !entries.some(item => item !== previous && item.celId === previous.celId)
        && !referencedCelIds(doc).includes(previous.celId);
      const celId = exclusive ? previous.celId : "brush_" + crypto.randomUUID();
      const entry = { id, name, celId, w: content.w, h: content.h, tintMode, spacing };
      return { ...doc, celStore: new Map(doc.celStore).set(celId, content.pixels.slice()),
        customBrushes: previous ? entries.map(item => item === previous ? entry : item) : [...entries, entry] };
    }, tabId, label("保存印章笔刷", "Save stamp"));
    if (saved) return tab(tabId)?.revision;
  }

  // Focusing during an editor's native modal lifetime is ignored. Wait for
  // the tool switch and leave destructive canvas shortcuts behind a real click.
  const focusStampButton = useRef(false);
  useLayoutEffect(() => {
    if (!focusStampButton.current) return;
    focusStampButton.current = false;
    if (pendingModal) return;
    // The dock may be paged or absent (for example on a tile layer).
    const button = document.querySelector<HTMLElement>(".controls .stamp-library-trigger");
    button?.focus();
    if (!button || document.activeElement !== button) {
      document.querySelector<HTMLElement>(".titlebar-command")?.focus({ preventScroll: true });
    }
  }, [pendingModal]);

  function loadStamp(source: string | StampInk, mode?: "rememberSource") {
    if (mode === "rememberSource" && typeof source !== "string") {
      // Saving a captured stamp keeps the library open and the current tool unchanged.
      setStamp(old => old && old.pixels === source.pixels ? { ...old, source: source.source } : old);
      return;
    }
    const saved = typeof source === "string" ? doc?.customBrushes?.find(brush => brush.id === source) : source;
    const pixels = saved && ("pixels" in saved ? saved.pixels : doc?.celStore.get(saved.celId));
    if (!saved || !pixels) { tell(label("找不到印章图像。", "Stamp image not found."), true); return; }
    const checked = validateStamp({ w: saved.w, h: saved.h, pixels }, saved.spacing, saved.tintMode);
    if (!checked.ok) { fail(checked.error); return; }
    // A decoded cel can be a tiny view into the source project's entire IPC packet.
    setStamp({ w: saved.w, h: saved.h, pixels: pixels.slice(),
      source: typeof source === "string" ? { shelf: "project", id: source } : source.source });
    patchBrush({ stampSpacing: saved.spacing, stampTint: saved.tintMode }, "stamp");
    focusStampButton.current = true;
    setModal(null);
    setHubOpen(false);
    pickTool("stamp", false, { focus: false });
  }

  function removeStamp(id: string, revision: number) {
    const current = tab();
    if (current?.id !== tabId || current.revision !== revision) return;
    const changed = editDocument((doc) => {
      const removed = doc.customBrushes?.find((brush) => brush.id === id);
      if (!removed) return { ok: false, error: new AppError("NOT_FOUND", label("印章已移除。", "Stamp removed.")) };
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

  function startHeartPractice() {
    if (modalRef.current || closeState.current.closing || closeState.current.quitting || closeState.current.finalizing) return;
    const canvas = freshDocument(label("第一颗心", "My first heart"), HEART_SIDE, HEART_SIDE, settings.defaultCanvas.fps);
    const id = addNewCanvas({ ...canvas, palette: [HEART_INK.pencil, HEART_INK.fill, ...canvas.palette] });
    if (!id) return;
    patchEditor({ grid: true, dark: false, timelineMode: "collapsed" }, id);
    beginHeart();
    setPractice({ tabId: id, heart: {} });
    setHubOpen(false);
    setFocus(false);
    finishTour();
  }

  function chooseHeartInk(next: keyof typeof HEART_INK) {
    if (!heart || !heartGuide || tabId !== workspace.current.activeTabId || !pickTool(next)) return;
    setFg(HEART_INK[next]);
    setBg(HEART_INK[next === "fill" ? "pencil" : "fill"]);
    setBrushLibrary(old => changeToolBrush(old, next, initialBrush));
  }

  async function openSample(kind: SampleKind, guide?: { signal?: AbortSignal; mode: "practice" | "tour" }): Promise<Result<void>> {
    const request = sampleRequest.current.start();
    const origin = modalRef.current;
    const sourceTab = workspace.current.activeTabId;
    let sample: Result<PixelDocument>;
    try {
      sample = runtime
        ? { ok: true, value: await bridge.exampleProject(kind) }
        : await (await import("./core/webSamples")).tryReadSample(kind, guide?.signal);
    } catch (error) {
      // Native IPC and the web module import can reject. Check ownership before reporting either failure.
      sample = { ok: false, error: toAppError(error, "IO") };
    }
    const { closing, quitting, finalizing } = closeState.current;
    if (guide?.signal?.aborted || !sampleRequest.current.isCurrent(request) || origin !== modalRef.current
      || (guide && (workspace.current.activeTabId !== sourceTab || origin)) || nativeDialogRef.current || quitting || closing || finalizing) {
      return { ok: false, error: new AppError("CANCELLED", label("已取消打开示例。", "Opening the sample was cancelled.")) };
    }
    if (!sample.ok) {
      if (guide?.signal && sample.error.kind !== "cancelled") recordDiagnostic("practice.load", sample.error, sourceTab);
      return sample;
    }
    const opened = addDocument(pointCopy(sample.value, ""), null, true);
    if (!opened.ok) return opened;
    if (guide?.mode === "practice") {
      const { palette, paletteVariants } = sample.value;
      setPractice({ tabId: opened.value, foxPalette: { palette, paletteVariants } });
      setFocus(false);
      finishTour();
    } else if (guide?.mode === "tour") {
      setTour({ tabId: opened.value, firstRun: false });
    }
    setHubOpen(false);
    tell(label("已打开示例副本 · 保存时请选择新位置", "Sample copy opened · Choose a new location to save"));
    return { ok: true, value: undefined };
  }

  function restoreFoxPalette() {
    if (!foxPalette || tabId !== workspace.current.activeTabId || !settle()) return;
    setPlaying(false);
    if (!editDocument(current => ({ ...current, ...foxPalette }), tabId, label("恢复示例配色", "Restore sample palette"))) return;
    patchEditor({ variant: null });
    setPractice(current => current?.tabId === tabId ? { ...current, playedSkin: undefined } : current);
  }

  function playAllFoxFrames() {
    if (!foxPalette || tabId !== workspace.current.activeTabId || !settle()) return;
    patchEditor({ previewLoop: undefined, timelineTag: null });
    setPlaying(true);
  }

  function startFoxPractice() {
    void openSample("fox", { mode: "practice" }).then(result => {
      if (!result.ok && result.error.kind !== "cancelled") fail(result.error);
    }).catch(fail);
  }

  function createTemplate(kind: TemplateKind, customName?: string) {
    // A quick-create click is the user's latest home-page choice. Invalidate a
    // sample request before its asynchronous read can commit a new tab.
    sampleRequest.current.invalidate();
    const name = customName ?? templateOptions().find(([id]) => id === kind)![1];
    const [width, height] = TEMPLATE_SIZE[kind];
    const template = kind === "autotile" ? tryCreateAutoTileTemplate("blob47", 16) : undefined;
    if (template && !template.ok) { fail(template.error); return; }
    let doc = template ? { ...template.value.doc, name }
      : freshDocument(name, width, height, settings.defaultCanvas.fps);
    if (kind === "ui") doc = { ...doc, metadata: setSlice9(doc.metadata, { l: 16, r: 16, t: 16, b: 16 }) };
    if (kind === "dungeon") {
      const asset = tryCreateTilesetAsset(label("地牢地板", "Dungeon floor"), 16, 16);
      if (!asset.ok) return fail(asset.error);
      const tileset = asset.value;
      const added = tryAddTilesetAsset(doc, tileset, new Map());
      if (!added.ok) return fail(added.error);
      const map = tryAddTilemapLayer(added.value, tileset.id, label("地牢瓦片", "Dungeon tiles"));
      if (!map.ok) return fail(map.error);
      const tile = new Uint8ClampedArray(16 * 16 * 4);
      for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
        tile.set(x === 0 || y === 0 ? [51, 58, 69, 255] : [85, 96, 109, 255], (y * 16 + x) * 4);
      }
      const filled = tryAddTile(map.value, tileset.id, tile);
      if (!filled.ok) return fail(filled.error);
      doc = filled.value;
      doc = { ...doc, tileConfig: { ...doc.tileConfig, showGrid: true } };
    }
    addTemplate(doc, kind);
  }

  function addTemplate(doc: PixelDocument, kind: TemplateKind) {
    const fps = Math.min(MAX_DEFAULT_FPS, settings.defaultCanvas.fps);
    const id = addNewCanvas(doc.fps === fps ? doc : { ...doc, fps,
      frames: doc.frames.map(frame => ({ ...frame, durationMs: normalizeDurationMs(1000 / fps) })) });
    if (!id) return;
    setModal(null);
    const regular = regularLayout.current;
    if (!regular.followInspector || regular.layout.maximize) return;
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
    if (!settle()) return;
    setPlaying(false);
    editDocument((doc) => insertFrame(doc));
  }
  function togglePlayback() {
    if (!doc) return;
    settle();
    setPlaying(!playing);
    view.current?.focus();
  }

  function exitPractice() {
    // Keep Delete and Cut off the artwork when the exit button disappears.
    const current = strip.current?.querySelector<HTMLElement>(".doc-tab.current .doc-name");
    current?.focus();
    if (!current || document.activeElement !== current) {
      document.querySelector<HTMLElement>(".titlebar-command")?.focus({ preventScroll: true });
    }
    setPlaying(false);
    setPractice(null);
  }

  function cancelInteraction() {
    if (tour?.firstRun) { finishTour(); return; }
    // Sampling and panning can own pointer capture while the Agent keeps drawing.
    if (view.current?.cancel()) return;
    if (practiceStep && !drawing && !floatRef.current && !selection) { exitPractice(); return; }
    if (drawing) {
      if (drawing.kind === "playback") agent.cancel(tabId, drawing);
      else if (drawing.target.requiresConfirmation || agentConfirmWritesRef.current) agent.interrupt(tabId, drawing);
      else requestDraftDiscard(tabId, drawing);
      return;
    }
    if (floatRef.current) setFloat(null);
    else if (picked.ids.length > 1) patchEditor({ layerSelection: undefined });
    else if (selection) setSelection(null);
    else if (tool === "stamp") pickTool("pencil");
    else setPlaying(false);
  }

  function exportCurrentPng() {
    if (doc && tabId === workspace.current.activeTabId) showModal({ kind: "export", currentPng: true });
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

  function stampCaptureLabel(compact = false) {
    if (takingStamp) return label("取消框选印章", "Cancel stamp capture");
    if (selection || floating) return label("选区转印章", compact ? "Use selection" : "Make stamp from selection");
    return label("框选印章", "Capture stamp");
  }
  const keys: ShortcutActions = {
    blocked: () => Boolean(menu || modal || macro || historyAnchor || paletteOpen || nativeDialogRef.current || closeState.current.finalizing || splashOpen || tourModalOpen),
    available: (id) => hubOpen ? id === "projectHub"
      : id.startsWith("tool.") || id === "holdLayerPick" ? !!doc
      : id === "merge" ? layerCommands.merge : id === "clipping" ? layerCommands.clip
      : id === "groupLayers" ? layerCommands.group : id === "ungroupLayers" ? layerCommands.ungroup
      : id === "duplicateLayers" ? layerCommands.duplicate
      : id === "undo" ? canUndo || (!drawing && manualEditPending(tabId)) : id === "redo" ? canRedo
      : id === "cut" || id === "clear" ? canRemovePixels
      : id === "smallerBrush" || id === "largerBrush" ? !!brushSizeKey()
      : !id.startsWith("tile") || id === "tileGrid" || doc?.layers[layer].kind === "tilemap",
    floating: () => Boolean(floatRef.current), moving: () => (tool === "move" || editingOutline) && !!doc,
    tool, holdEraser: () => pickTool("eraser", false, { holdEraser: true }),
    releaseEraser: (choiceId, tap) => {
      if (choiceId !== toolChoiceId.current) return;
      if (tap) pickTool("eraser", false, { focus: false });
      else {
        view.current?.settle("tool");
        setEraserHold(null);
      }
    },
    selectTool: (next) => pickTool(toolForShortcut(next)),
    pan: setSpace, holdOnion: setOnionHeld,
    holdLayerPick: held => setLayerPick(held ? "" : null),
    nudge: (x, y) => {
      if (view.current?.nudgePointer?.(x, y)) return;
      const edit = floatRef.current;
      if (edit) setFloat({ ...edit, image: translateFloating(edit.image, x, y) });
      else if (editingOutline && doc && selection) setSelection(moveOutline(selection, { x, y }, doc.width, doc.height));
      else if (tool === "move") commitLayerMove(picked.ids, { x, y });
    },
    new: () => showModal({ kind: "new" }), open: () => requestOpen(),
    save: () => { if (active) void saveDocument(active.id); }, saveAs: () => { if (active) void saveDocument(active.id, true); },
    restorePoints: () => { if (runtime) showModal({ kind: "restorePoints" }); },
    saveAll: () => openSaves(), nextTab: () => stepTab(1), previousTab: () => stepTab(-1),
    close: () => requestClose(), reopen: () => { void reopenClosed().catch(fail); },
    export: () => { if (doc) showModal(doc.material3d ? { kind: "materialExport" } : { kind: "export" }); }, sync: requestSync,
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
    cancelPointer: () => !!view.current?.cancel("pointer"),
    enter: () => { if (floatRef.current) dropFloat(); else if (!view.current?.confirm?.()) togglePlayback(); },
    previousFrame: () => frameStep(-1), nextFrame: () => frameStep(1),
    smallerBrush: () => stepBrush(-1), largerBrush: () => stepBrush(1),
    projectHub: () => setHubOpen((open) => !open),
    macroLibrary: () => openMacro(),
    valueCheck: () => { if (active) updateWorkspace((state) => setTabView(state, tabId, { valueCheck: !active.valueCheck })); },
    split: () => { if (active) changeSplit({ ...active.splitView, enabled: !active.splitView.enabled }); },
    captureBrush: () => takingStamp ? setStampRequest(null) : captureStamp(),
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
      action: toggleLight, checked: lighting, disabled: !canLight,
      description: doc && !canLight ? lightingSizeLimit(settings.locale === "en-US") : undefined },
    showGuides: { commandId: "guides.visible", text: label("显示参考线", "Show ruler guides"), icon: Ruler,
      action: () => { if (editor) patchEditor({ guides: { ...editor.guides, visible: !editor.guides.visible } }); },
      checked: editor?.guides.visible ?? false, disabled: noDoc },
    frameDiff: { commandId: "frameDiff", text: label("帧差异高亮检查", "Frame diff highlight"), icon: GitCompareArrows,
      action: () => { if (editor) patchEditor({ frameDiff: !editor.frameDiff }); },
      checked: editor?.frameDiff ?? false, disabled: noDoc || (doc?.frames.length ?? 0) < 2 },
    reference: { commandId: "referenceBoard", text: label("悬浮参考图板", "Floating reference board"), icon: PictureInPicture2,
      action: () => setRefBoardOpen(!refBoardOpen), checked: refBoardOpen && !noDoc, disabled: noDoc },
    agentComparison: { commandId: "compareAgent", text: label("Agent 作画前后对比…", "Compare Agent edits…"), icon: Sparkles,
      action: () => showModal({ kind: "compare", agent: true }), disabled: !lastAgentEdit },
  } satisfies Record<string, NonNullable<MenuItem>>;
  const exportItem: MenuItem = {
    text: label("导出与引擎预设", "Export and engine profiles"), commandId: "export", icon: Download,
    action: keys.export, keys: shortcut("export"), disabled: noDoc,
  };
  const copyAgentSelectionRef = useRef(copyAgentSelection);
  copyAgentSelectionRef.current = copyAgentSelection;
  const agentSelectionDisabled = !selection?.bounds.w || !!floating || !target || paintChannel !== "diffuse" || !!drawing
    || agentReadOnly || agentLockedTabs.has(tabId);
  const agentSelection: MenuItem = useMemo(() => runtime ? {
    text: label("限定此选区并复制指令", "Limit Agent to selection and copy instructions"),
    icon: Copy, keywords: "Agent 局部精修 选区写入范围 selection scope",
    disabled: agentSelectionDisabled,
    action: () => { void copyAgentSelectionRef.current().catch(error => tell(error, true, { tabId, source: "agent" })); },
  } : null, [agentSelectionDisabled, settings.locale, tabId]);
  const layerListState: LayerListState = useMemo(() => ({
    layerSearch: editor?.layerSearch,
    layerFolds: editor?.layerFolds,
    foldedAt: editor?.foldedAt,
  }), [editor?.layerSearch, editor?.layerFolds, editor?.foldedAt]);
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

  const openOrImportItem: NonNullable<MenuItem> = {
    text: label("打开或导入…", "Open or import…"), icon: FolderOpen, action: keys.open, keys: shortcut("open"), disabled: !runtime,
    keywords: [t("document.open"), t("import.aseprite"), t("import.gif"), "打开工程 导入 GIF 动画 PNG Aseprite PXP"].join(" "),
  };
  const importExtrasMenu: MenuItem[] = [
    { text: label("导入精灵表…", "Import sprite sheet…"), icon: Scissors, commandId: "importSheet",
      keywords: "精灵表可视化切片导入 固定网格 grid sprite sheet slicer", action: () => showModal({ kind: "sheet", mode: "grid" }) },
    { text: label("概念图智能像素化…", "Pixelate concept image…"), icon: Sparkles, action: () => showModal({ kind: "pixelate" }) },
    null,
    { text: label("新建 Auto-Tile 模板", "New autotile template"), icon: Grid2X2, action: () => op("template") },
  ];
  const menus: [string, MenuItem[]][] = [
    [label("文件", "File"), [
      { text: t("document.new"), icon: FilePlus2, action: keys.new, keys: shortcut("new") },
      openOrImportItem,
      { text: t("document.recent"), icon: Clock, action: () => showWelcome(welcomeButton.current ?? { x: 6, y: 46 }) },
      { text: label("导入与模板", "Import & templates"), icon: Scissors, children: importExtrasMenu },
      null,
      { text: t("common.save"), icon: Save, action: keys.save, keys: shortcut("save"), disabled: noDoc || !runtime },
      { text: label("另存为", "Save as"), icon: Save, action: keys.saveAs, keys: shortcut("saveAs"), disabled: noDoc || !runtime },
      { text: label("批量与还原", "Batch save & restore"), icon: Bookmark, disabled: !runtime, children: [
        { text: label("批量保存…", "Save multiple projects…"), icon: Layers, action: keys.saveAll, keys: shortcut("saveAll"), disabled: noDoc || !runtime },
        { text: label("工程还原点…", "Restore points…"), icon: Bookmark, action: keys.restorePoints, keys: shortcut("restorePoints"), disabled: !runtime },
      ] },
      { text: label("导出", "Export"), icon: Download, disabled: noDoc, children: [
        exportItem,
        { text: label("导出当前帧 PNG…", "Export current frame as PNG…"), icon: FileImage, commandId: "exportCurrentPng",
          action: exportCurrentPng, disabled: noDoc },
        { text: label("导出位图字体…", "Export bitmap font…"), icon: Type, action: () => showModal({ kind: "bmfont" }), disabled: noDoc },
      ] },
      null,
      { text: label("标签页", "Tabs"), icon: Layers, children: [
        { text: label("重新打开关闭的工程", "Reopen closed project"), icon: RotateCcw, action: keys.reopen, keys: shortcut("reopen"), disabled: !closedTabs.length },
        { text: label("上一个工程", "Previous project"), action: keys.previousTab, keys: shortcut("previousTab"), disabled: state.tabs.length < 2 },
        { text: label("下一个工程", "Next project"), action: keys.nextTab, keys: shortcut("nextTab"), disabled: state.tabs.length < 2 },
        null,
        { text: label("关闭标签", "Close tab"), icon: X, action: keys.close, keys: shortcut("close"), disabled: noDoc },
      ] },
      ...(runtime ? [null, { text: label("退出 PixelPen", "Quit PixelPen"), action: handleWindowClose }] : []),
    ]],
    [label("编辑", "Edit"), [
      { text: t("edit.undo"), icon: Undo2, action: keys.undo, keys: shortcut("undo"), disabled: !canUndo },
      { text: t("edit.redo"), icon: Redo2, action: keys.redo, keys: shortcut("redo"), disabled: !canRedo },
      { text: t("history.title"), commandId: "history", keywords: "视觉快照 历史记录 Visual snapshots History", icon: History,
        action: toggleHistory, disabled: noDoc },
      null,
      { text: label("剪切", "Cut"), icon: Scissors, action: keys.cut, keys: shortcut("cut"), disabled: !canRemovePixels },
      { text: label("复制", "Copy"), icon: Copy, action: keys.copy, keys: shortcut("copy"), disabled: !target },
      { text: label("粘贴", "Paste"), icon: Clipboard, action: keys.paste, keys: shortcut("paste"), disabled: !target || target.alphaLock },
      { text: label("清除", "Clear"), icon: Trash2, action: keys.clear, keys: shortcut("clear"), disabled: !canRemovePixels },
      null,
      { text: label("选区", "Selection"), icon: Scan, disabled: noDoc, children: [
        { text: label("全选", "Select all"), icon: Scan, action: keys.selectAll, keys: shortcut("selectAll"), disabled: noDoc },
        { text: label("取消选区", "Deselect"), icon: X, action: keys.deselect, keys: shortcut("deselect"), disabled: !selection && !floating },
        { text: label("反选", "Invert selection"), icon: Contrast, action: keys.invert, keys: shortcut("invert"), disabled: noDoc },
        null,
        ...([["expand", label("扩展选区…", "Expand selection…")], ["contract", label("收缩选区…", "Contract selection…")],
          ["border", label("边界选区…", "Selection border…")], ["stroke", label("选区描边…", "Stroke selection…")]] as const)
          .map(([operation, text]) => ({ text, icon: Scan, action: () => showModal({ kind: "modifySelection", operation }),
            disabled: !selection || operation === "stroke" && (!target || target.alphaLock) })),
        ...(agentSelection ? [null, agentSelection] : []),
      ] },
      { text: label("变换", "Transform"), icon: Move, disabled: noDoc, children: [
        { text: transformTitle, icon: Move, action: keys.transform, keys: shortcut("transform"), disabled: !!transformBlocked },
        { text: label("像素错切变形…", "Pixel shear / skew…"), icon: SlidersHorizontal, action: () => op("shear"), disabled: rasterUnavailable },
        { text: label("跨帧批量变换…", "Batch cel transform…"), icon: Layers, action: () => showModal({ kind: "batch" }), disabled: rasterUnavailable },
      ] },
      { text: label("印章与素材", "Stamps & library"), icon: Stamp, children: [
        { text: stampCaptureLabel(),
          keywords: "捕获印章笔刷 Capture stamp", icon: Stamp, action: keys.captureBrush,
          keys: shortcut("captureBrush"), disabled: noDoc },
        { text: label("印章库…", "Stamp library…"), keywords: "工程印章笔刷 笔刷槽 Project stamps", icon: Brush,
          action: () => showModal({ kind: "brushes" }), disabled: noDoc },
        null,
        { text: label("多帧素材库…", "Sprite library…"), icon: Grid2X2, action: keys.spriteLibrary, keys: shortcut("spriteLibrary") },
      ] },
    ]],
    [label("画布", "Canvas"), [
      { text: label("调整画布尺寸", "Resize canvas"), icon: Maximize2, action: () => showModal({ kind: "resize" }), disabled: canvasLocked },
      { text: label("整图缩放", "Scale image"), icon: Image, action: () => op("scale"), disabled: canvasLocked },
      { text: label("按选区裁切", "Crop to selection"), icon: Crop, action: cropSelection, disabled: canvasLocked || !selection?.bounds.w },
      { text: label("自动裁切透明边缘", "Trim transparent edges"), icon: Scissors, action: () => op("trim"), disabled: canvasLocked },
      null,
      { text: label("旋转与翻转", "Rotate & flip"), icon: RotateCw, disabled: canvasLocked, children: [
        { text: label("旋转 90° 顺时针", "Rotate 90° clockwise"), icon: RotateCw, action: () => flipOrRotate(90), disabled: canvasLocked },
        { text: label("旋转 90° 逆时针", "Rotate 90° counterclockwise"), icon: RotateCcw, action: () => flipOrRotate(-90), disabled: canvasLocked },
        { text: label("旋转 180°", "Rotate 180°"), icon: RotateCw, action: () => flipOrRotate(180), disabled: canvasLocked },
        null,
        { text: label("水平翻转", "Flip horizontally"), icon: FlipHorizontal2, action: () => flipOrRotate("x"), disabled: canvasLocked },
        { text: label("垂直翻转", "Flip vertically"), icon: FlipVertical2, action: () => flipOrRotate("y"), disabled: canvasLocked },
      ] },
      { text: label("平铺与等距", "Wrap & isometric"), icon: Grid2X2, disabled: rasterUnavailable, children: [
        { text: label("循环偏移", "Wrap offset"), icon: Repeat2, action: () => op("offset"), disabled: rasterUnavailable },
        { text: label("2:1 等距立方体 / 菱形模板…", "2:1 Isometric cube / diamond…"), icon: Grid2X2, action: () => op("isoCube"), disabled: rasterUnavailable || target.alphaLock },
      ] },
    ]],
    [label("图层", "Layer"), [
      { text: label("新建图层", "New layer"), icon: Plus, action: keys.layer, keys: shortcut("layer"), disabled: noDoc },
      { text: label("新建图层组", "New group"), icon: Folder, action: () => appendLayer(true), disabled: noDoc },
      { text: label("重命名图层", "Rename layer"), icon: Tag, action: keys.renameLayer, keys: shortcut("renameLayer"), disabled: noDoc },
      { text: label("复制图层", "Duplicate layer"), icon: Copy, action: keys.duplicateLayers, keys: shortcut("duplicateLayers"), disabled: !layerCommands.duplicate },
      { text: label("删除图层", "Delete layer"), icon: Trash2, action: () => layerAction("delete"),
        detail: layerCommands.materialProtected ? t("layer.materialRequired") : undefined,
        description: layerCommands.materialProtected ? t("layer.materialDelete") : undefined,
        disabled: !layerCommands.remove },
      null,
      { text: label("编组与效果", "Groups & effects"), icon: Sparkles, disabled: noDoc, children: [
        { text: label("编组", "Group layers"), icon: Folder, action: keys.groupLayers, keys: shortcut("groupLayers"), disabled: !layerCommands.group },
        { text: label("解组", "Ungroup layers"), icon: FolderOpen, action: keys.ungroupLayers, keys: shortcut("ungroupLayers"), disabled: !layerCommands.ungroup },
        null,
        { text: label("剪贴蒙版", "Clipping mask"), icon: CornerDownRight, action: keys.clipping, keys: shortcut("clipping"),
          checked: Boolean(selectedLayer?.clippingMask), disabled: !layerCommands.clip },
        { text: label("实时图层特效…", "Live layer effects…"), icon: Sparkles, action: () => { if (selectedLayer) showModal({ kind: "liveFx", layerId: selectedLayer.id }); },
          disabled: !selectedLayer || selectedLayer.kind === "reference" },
      ] },
      { text: label("合并", "Merge"), icon: Merge, disabled: noDoc, children: [
        { text: label("向下合并", "Merge down"), icon: Merge, action: keys.merge, keys: shortcut("merge"), disabled: !layerCommands.merge },
        { text: label("合并可见图层", "Merge visible"), icon: Layers, action: () => runLayerCommand("visible"), disabled: !layerCommands.visible },
        { text: label("拼合图像", "Flatten image"), icon: Layers, action: () => runLayerCommand("flatten"), disabled: !layerCommands.flatten },
      ] },
    ]],
    [label("滤镜", "Filters"), [
      { text: label("效果", "Effects"), icon: Sparkles, disabled: rasterUnavailable, children: [
        { text: label("自动描边…", "Outline…"), icon: Sparkles, action: () => op("outline"), disabled: rasterUnavailable },
        { text: label("像素投影…", "Drop shadow…"), icon: Layers, action: () => op("dropShadow"), disabled: rasterUnavailable },
      ] },
      { text: label("色彩调整", "Color adjustments"), icon: Palette, disabled: rasterUnavailable, children: [
        { text: label("HSV 色彩调整…", "Adjust HSV…"), icon: SlidersHorizontal, action: () => op("hsv"), disabled: rasterUnavailable },
        { text: label("亮度与对比度…", "Brightness and contrast…"), icon: Contrast, action: () => op("contrast"), disabled: rasterUnavailable },
        { text: label("颜色替换…", "Replace color…"), icon: Palette, action: () => op("replace"), disabled: rasterUnavailable },
        { text: label("颜色量化到调色板…", "Quantize to palette…"), icon: Palette, action: () => op("quantize"), disabled: rasterUnavailable },
        null,
        { text: label("灰度化 · 写入像素", "Convert pixels to grayscale"), keywords: "Convert to grayscale", icon: Contrast, action: () => runFilter("gray"), disabled: celUnavailable },
        { text: label("反相", "Invert colors"), icon: Blend, action: () => runFilter("invert"), disabled: celUnavailable },
      ] },
      { text: label("杂点清理", "Cleanup"), icon: WandSparkles, disabled: !target?.layerId, children: [
        { text: label("标记八邻孤点", "Select 8-way isolated pixels"), keywords: "标记孤立像素 Select isolated pixels",
          icon: WandSparkles, action: () => inspectIsolated(false), disabled: !target?.layerId },
        { text: label("移除八邻孤点…", "Remove 8-way isolated pixels…"), keywords: "移除孤立像素 Remove isolated pixels",
          icon: Sparkles, action: () => inspectIsolated(true), disabled: !target?.layerId || target.alphaLock },
      ] },
      null,
      { text: label("动作扩展库…", "Action library…"), icon: Play, keys: shortcut("macroLibrary"), action: keys.macroLibrary, disabled: !runtime },
      { text: label("批量整理素材…", "Batch process assets…"), keywords: "批量 AI 资产风格统一管线 unify-assets style pipeline", icon: FolderOpen, action: () => showModal({ kind: "stylePipeline" }) },
    ]],
    [label("动画", "Animation"), [
      { text: label("对齐帧…", "Align frames…"), icon: ArrowDownToLine, keywords: "批量脚底贴地对齐 底边 锚点 ground pivot",
        action: () => showModal({ kind: "alignFrames", tabId, selected: frameRange }), disabled: !doc || doc.frames.length < 2 },
      { text: label("残影、拉丝与二次运动…", "Afterimages, smears and secondary motion…"), icon: Activity, action: () => showModal({ kind: "motion" }), disabled: noDoc },
      { text: label("支撑脚滑移检查…", "Foot slide check…"), icon: Footprints, keywords: "滑步 接地 脚底 foot contact ground drift",
        action: () => showModal({ kind: "footCheck" }), disabled: !doc || doc.frames.length < 2 },
      null,
      { text: label("运动轨迹", "Motion path"), icon: Activity, action: keys.motionPath, keys: shortcut("motionPath"), checked: Boolean(motionTarget), disabled: noDoc },
      { text: label("显示音频轨", "Show audio track"), icon: Music, action: showAudioTrack, disabled: noDoc },
    ]],
    [label("视图", "View"), [
      { text: label("快速定位…", "Quick navigation…"), icon: Search, action: keys.quickNavigate, keys: shortcut("quickNavigate") },
      { text: label("工作区布局", "Workspace layout"), icon: Columns2,
        children: layoutMenu(layoutControls, (inspector) => { setFocus(false); setSidebarOpen(true); if (doc) patchEditor({ inspector }); }) },
      { text: label("显示时间轴", "Show timeline"), icon: Film, checked: !focus && !timelineCollapsed, disabled: noDoc,
        action: () => { setFocus(false); setTimelineCollapsed(!focus && !timelineCollapsed); } },
      { text: label("专注模式", "Focus mode"), icon: Focus, action: keys.focus, keys: shortcut("focus"), checked: focus },
      { text: t("workspace.title"), icon: PanelLeftOpen, action: keys.projectHub, keys: shortcut("projectHub"), checked: hubOpen },
      null,
      { text: label("适应窗口", "Fit view"), icon: Focus, action: keys.fit, keys: shortcut("fit"), disabled: noDoc },
      { text: label("实际像素 100%", "Actual pixels 100%"), icon: Maximize2, action: keys.actual, keys: shortcut("actual"), disabled: noDoc },
      null,
      { text: label("网格与辅助", "Grid & guides"), icon: Grid3X3, disabled: noDoc, children: [
        canvasCommands.grid, canvasCommands.tileGrid, canvasCommands.wrap,
        null,
        { icon: FlipHorizontal2, text: label("多轴对称", "Symmetry"), disabled: noDoc,
          checked: Boolean(editor && editor.symmetry.mode !== "none"), children: symmetryMenu },
        { icon: Ruler, text: label("标尺参考线", "Ruler guides"), disabled: noDoc,
          checked: Boolean(editor?.guides.visible && editor.guides.items.length > 0), children: guidesMenu },
        null,
        { text: label("显示游戏标注", "Show game annotations"), icon: Eye, action: () => patchEditor({ annotationsVisible: !editor.annotationsVisible }),
          checked: editor?.annotationsVisible ?? false, disabled: noDoc },
        canvasCommands.reference,
      ] },
      { text: label("画面检查", "Inspect & preview"), icon: Scan, disabled: noDoc, children: [
        canvasCommands.artCheck, canvasCommands.valueCheck, canvasCommands.frameDiff,
        null,
        { text: label("画面对比与基准", "Compare and set baseline"), icon: Columns2, children: comparisonMenu, disabled: noDoc },
        canvasCommands.split, canvasCommands.light,
      ] },
      { text: label("外观与底纹", "Appearance & backdrop"), icon: resolvedTheme === "dark" ? Sun : Moon, children: [
        { text: label("深色画布底纹", "Dark canvas background"), icon: Moon, action: toggleCanvasChecker,
          checked: canvasChecker === "dark", disabled: noDoc },
        { text: label(resolvedTheme === "dark" ? "切换浅色主题" : "切换深色主题", resolvedTheme === "dark" ? "Switch to Light Theme" : "Switch to Dark Theme"),
          icon: resolvedTheme === "dark" ? Sun : Moon, action: () => toggleAppearance() },
      ] },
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
      { text: label("跟练 · 画第一颗心", "Practice · Draw your first heart"), icon: toolIcons.pencil, action: startHeartPractice },
      { text: label("跟练 · 给狐狸换色", "Practice · Recolor the fox"), icon: Palette, action: startFoxPractice },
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

  function toggleMaterialView() {
    if (!active || workspace.current.activeTabId !== active.id) return;
    if (active.splitView.enabled) changeSplit({ ...active.splitView, enabled: false });
    patchEditor({ materialHidden: showMaterial3D });
  }
  function openCanvasOptions(anchor: HTMLElement) {
    // Test the actual controls, since the inspector can move the editor across
    // its container breakpoints without changing the window size.
    const shortcuts = canvasShortcuts.current;
    const items: MenuItem[] = shortcuts?.getClientRects().length
      ? viewOptions.filter(item => !item.quick) : [...viewOptions];
    if (canLight && (focus || !sidebarOpen)) {
      items.push({ icon: SlidersHorizontal, text: label("材质与光照", "Materials & lighting"), action: () => openMaterialEditor() });
    }
    const tools = anchor.parentElement;
    if (!tools?.querySelector(".canvas-focus")?.getClientRects().length) {
      if (drawing) items.unshift(...drawingActions(tabId, drawing), null);
      items.push(null);
      if (doc?.material3d) items.push({ icon: Box, text: label("3D 材质视图", "3D material view"),
        checked: showMaterial3D, action: toggleMaterialView });
      if (!focus) items.push({ icon: PanelRight, text: label("显示或隐藏检查器", "Toggle inspector"),
        checked: sidebarOpen, action: () => setSidebarOpen(!sidebarOpen) });
      items.push({ icon: Focus, text: label("专注模式", "Focus mode"), keys: shortcut("focus"), checked: focus, action: keys.focus });
    }
    showMenu(anchor, items);
  }

  const strip = useRef<HTMLDivElement>(null);
  const hasActivity = agent.drawings.size > 0 || agentWriteChoices.length > 0 ||
    state.tabs.some(item => agent.completedTabs.get(item.id)?.revision === item.revision);
  const reorderTabs = useCallback((from: number, to: number) => {
    updateWorkspace((previous) => reorderTab(previous, from, to));
  }, []);
  const openTabContextMenu = useCallback((item: DocTab, x: number, y: number) => {
    setMenu({ x, y, items: tabMenu(item), tabTarget: item.id, ownerId: state.activeTabId });
  }, [tabMenu, state.activeTabId]);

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

  async function runExport(profile: ExportProfile, options: OneOffExport, approved: bridge.PlannedOutput[], source: PixelDocument,
    isCurrent: () => boolean): Promise<Result<string>> {
    if (!active || !doc) return { ok: false, error: new AppError("TAB_NOT_FOUND", label("工程已关闭。", "Project is closed.")) };
    const outcome = await profiles.publish(active, profile, options, approved, source);
    // Opening another project can unmount the dialog while its approved write is still running.
    const owner = tab(active.id);
    const current = isCurrent() && modalRef.current === modal && workspace.current.activeTabId === active.id
      && owner?.revision === active.revision && owner.activeFrame === frame;
    const origin = current ? "" : [tabTitle(active), options.frame !== undefined && label(`第 ${options.frame + 1} 帧`, `Frame ${options.frame + 1}`),
      doc.paletteVariants.find(item => item.id === options.variantId)?.name].filter(Boolean).join(" · ");
    if (!outcome.ok) {
      const { error } = outcome;
      if (error.kind === "cancelled") return outcome;
      recordDiagnostic("files.export", error, active.id);
      if (!current) {
        const text = [label("导出失败", "Export failed"), origin, profile.name, errorMessage(error)].join(" · ");
        setIssues(old => reportIssue(old, { tabId: owner?.id ?? null, source: "general", text, code: error.code,
          severity: error.severity === "info" ? "warning" : error.severity }));
      }
      return outcome;
    }
    const result = outcome.value;
    if (current && practiceExport && profile.target === "png-sheet" && options.frame === frame
      && (options.variantId ?? null) === variant && result.files.length === 1) {
      setPractice(latest => latest === practice ? null : latest);
    }
    const message = syncDescription([result]);
    tell([current ? label("已导出", "Exported") : label("先前导出已完成", "Earlier export completed"), origin, message]
      .filter(Boolean).join(" · "), false, { tabId: active.id });
    return { ok: true, value: message };
  }

  function handleWindowMinimize() {
    if (runtime) void getCurrentWindow().minimize().catch(fail);
  }

  function handleWindowToggleMaximize() {
    if (runtime) void getCurrentWindow().toggleMaximize().catch(fail);
  }

  function handleWindowClose() {
    if (!runtime) return;
    if (blockedByDialog(!!modalRef.current, nativeDialogRef.current, !!macro)) return;
    setMenu(null);
    setHistoryAnchor(null);
    setComparingSlot(null);
    setPaletteOpen(false);
    requestQuit();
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
        defaultForGroup: entry.action === keys.previousTab || entry.action === keys.nextTab ? parent?.text : undefined,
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
      for (const { key, ...entry } of materialEditorCommands(editing3D, settings.locale)) {
        commands.push({ ...entry, kind: "command", icon: key ? Brush : Sun, disabled: !canLight,
          run: () => { if (tab()?.id === tabId) openMaterialEditor(key); } });
      }
      for (const kind of ["harbor", "fox", "potion"] as const) {
        const [zh, en] = sampleNames[kind];
        commands.push({ kind: "command", id: "sample:" + kind, icon: FileImage,
          title: label(zh, en), category: label("示例工程", "Sample projects"),
          keywords: "示例工程 sample projects " + zh + " " + en, run: () => {
            void openSample(kind).then(result => { if (!result.ok && result.error.kind !== "cancelled") fail(result.error); }).catch(fail);
          } });
      }
      items.push(...uniqueMenuCommands(commands));
      if (runtime) for (const group of groups) {
        for (const action of group.actions) {
          const normals = generatesNormals(action);
          const review = writesFiles(action);
          items.push({
            kind: "macro", id: "macro:" + group.key + ":" + action.name, icon: review ? Download : Play,
            title: action.name + (review ? label(" · 确认导出…", " · Review export…") : ""),
            category: group.name, keywords: "动作宏 自动化 扩展 macro action " + group.name,
            // Keep unavailable names in the index so Enter cannot run a fuzzy match.
            aliases: normals && group.key === "builtins" ? ["全帧法线", "全帧生成法线", "Normal maps", "Generate normals"]
              : review ? [action.name] : undefined,
            disabled: noDoc || (normals && (!canLight || !!doc?.material3d)),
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
          detail: toolId === "stamp" && !stamp ? label("框选印章或从印章库载入", "Capture a stamp or open the stamp library") : undefined,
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
        title: item.recovery ? displayTabName(item) : tabTitle(item), icon: FileImage, keywords: tabDescription(item),
        badges: projectBadges?.get(id), folder: item.path ? folders.get(item.path) : undefined,
        detail: tabDescription(item) ?? label("未保存", "Unsaved"), checked: item.id === tabId,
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
    doc, editing3D, canLight, openMaterialEditor, editor?.timelineTag, variant, frameCache, thumbnailSource]);

  const statusFile = fileStatus(active, !!dirty, !!draftSaved, saving.has(tabId));
  const fileDetail = statusFile === "review" ? label("磁盘版本有变化，点击核对版本", "File changed on disk. Review versions")
    : savedStrokes ? shortcutTitle(label("Agent 草稿已存至本地，另存进度副本", "Agent draft saved locally. Save a copy"), "save")
    : draftSaved ? shortcutTitle(label("已保留本地恢复副本，保存工程", "Local recovery copy retained. Save project"), "save")
    : active?.recovery?.sourcePath ? tabDescription(active)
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
  const activeApproval = agentWriteChoices.some(entry => entry.tabId === tabId);
  useLayoutEffect(() => {
    if (drawing?.kind !== "stream") return;
    const count = strip.current?.querySelector(".doc-tab.current [data-stream-count] .doc-status-value");
    if (!count) { setAgentCountHidden(true); return; }
    const observer = new IntersectionObserver(([entry]) => {
      setAgentCountHidden(!entry.isIntersecting || entry.intersectionRatio < 0.98);
    }, { root: strip.current, threshold: 0.98 });
    observer.observe(count);
    return () => observer.disconnect();
  }, [tabId, drawing?.kind, activeApproval]);
  function statusAction(): StatusAction {
    if (pointerAction) {
      const cancel = (text: string) => [shortcut("cancel"), text].filter(Boolean).join(" ");
      if (pointerAction === "pan") return { title: toolName("hand"), hints: [cancel(label("结束平移", "End pan"))] };
      if (pointerAction === "size") return { title: label("笔刷大小", "Brush size"),
        hints: [cancel(label("取消调整", "Cancel resize")), label("松开确认", "Release to apply")] };
      // Compact layouts hide the second hint, so keep the sample target in the title.
      const skinMode = variant && paintChannel === "diffuse"
        ? colorPrefs.picker.skin === "display" ? label("显示色", "Display") : label("源色", "Source") : "";
      const release = (pointerAction === "bg" ? label("松开取背景色", "Release for background")
        : label("松开取前景色", "Release for foreground")) + (skinMode ? " · " + skinMode : "");
      const cancelSample = cancel(label("取消取色", "Cancel sampling"));
      return { title: release, hints: [cancelSample], detail: [toolName("picker"), cancelSample, release].join(" · ") };
    }
    if (layerPick !== null) return { title: label("临时选层", "Pick layer"),
      hints: [layerPick || label("点击像素选层", "Click a pixel"), label("松开返回原工具", "Release to resume")] };
    const cancel = drawing || floating || takingStamp || (selection && !selection.bounds.w) ? shortcut("cancel") : "";
    const cancelHint = [cancel, t("common.cancel")].filter(Boolean).join(" ");
    if (drawing) {
      const progress = drawing.kind !== "stream" ? drawing.info.label
        : savedStrokes ? label(`${savedStrokes} 笔`, savedStrokes === 1 ? "1 stroke" : `${savedStrokes} strokes`)
          : label("等待落笔", "Waiting for strokes");
      const stop = drawing.kind === "stream" ? [cancel, agentConfirmWrites || drawing.target.requiresConfirmation
        ? savedStrokes ? label("保留草稿", "Keep draft") : label("停止", "Stop")
        : label("丢弃", "Discard")].filter(Boolean).join(" ") : cancelHint;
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
    if (takingStamp) return { title: label("框选印章", "Capture stamp"),
      hints: [label("拖框后松开即可使用", "Drag and release to use"), cancelHint] };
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
        return { title: pixel, hints: [tiles.onlyCell ? label("仅修改落笔格", "Only the starting cell") : label("同一瓦片同步更新", "Edits all copies"),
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
    const normalBrush = editChannel === "normal" ? editor?.normalBrush ?? "direction" : undefined;
    return toolActivity(tool, shortcut, right, brush.shadeMode === "replace" ? "replace" : brush.shadeDirection, eraserBrush.width, normalBrush);
  }
  // Stable identities for callbacks handed to memoized panels. App re-renders on every
  // stroke draft frame; these wrappers keep those panels' props unchanged and forward to
  // the latest render's closures. Never call them during render.
  const actions = useStableHandlers({
    editChannel: (key: EditChannel) => {
      selectEditChannel(key);
      if (key !== "diffuse") openMaterialEditor();
    },
    showMaterial: () => openMaterialEditor(),
    setMaterialDisplay, setNormalBrush,
    activate: (family: ToolFamily) => { keys.selectTool(family); },
    selectTool: (next: Tool) => { pickTool(next); },
    swapColors: () => { swapColors(); },
    showMenu: (anchor: Parameters<OpenMenu>[0], items: MenuItem[], source?: Parameters<OpenMenu>[2]) => showMenu(anchor, items, source),
    railColor: (secondary: boolean) => showModal({ kind: "color", target: secondary ? "bg" : "fg" }),
    changePicker: (patch: Partial<PickerOptions>) => setColorPrefs((old) => ({ ...old, picker: { ...old.picker, ...patch } })),
    onMoveAuto: (auto: boolean) => {
      setMoveSelectedOnly(false);
      setMove((old) => ({ ...old, auto }));
    },
    changeBrush: (patch: Partial<BrushSettings>) => patchBrush(patch),
    customPattern: () => showModal({ kind: "dither" }),
    editRamp: () => showModal({ kind: "ramp" }),
    transform: (action: TransformAction) => transform(action),
    changeSelection: (patch: Partial<SelectionOptions>) => setSelectionOptions((prev) => ({ ...prev, ...patch })),
    manageBrushes: () => modalRef.current?.kind === "brushes" ? closeModal() : showModal({ kind: "brushes" }),
    captureBrush: keys.captureBrush,
    pixelText: () => showModal({ kind: "pixelText" }),
    annotationMode: (mode: AnnotationMode) => selectAnnotationMode(mode),
    annotationName: (annotationName: string) => patchEditor({ annotationName }),
    annotationHold: (hold: boolean) => patchEditor({ hold }),
    temporaryAudio: (temporaryAudio?: TemporaryAudio) => patchEditor({ temporaryAudio }, tabId),
    documentChange: (next: PixelDocument, title: string) => {
      if (!settle()) return false;
      setPlaying(false);
      const committed = editDocument(() => next, tabId, title);
      if (committed && doc && next.tags.length > doc.tags.length) setNewTimelineTag(next.tags.at(-1));
      return committed;
    },
    reviewAlignment: (selected: string[], mode: "bottom" | "pivotCenter") => showModal({ kind: "alignFrames", tabId, selected, mode }),
    playingChange: (value: boolean) => { settle(); setPlaying(value); },
    selectedTagChange: (timelineTag: string | null) => {
      // A deleted Tag can be cleared underneath a still-valid temporary loop.
      patchEditor(timelineTag === null ? { timelineTag } : { timelineTag, previewLoop: undefined });
    },
    loopChange: (loop?: PreviewLoop) => patchEditor({ previewLoop: loop }),
    speedChange: (previewRate: number) => patchEditor({ previewRate }),
    zoomChange: (timelineZoom: number) => patchEditor({ timelineZoom }),
    collapseChange: (collapsed: boolean) => setTimelineCollapsed(collapsed),
    onionChange: (onionEnabled: boolean, onion: OnionSettings) => patchEditor({ onionEnabled: onionEnabled !== onionHeld, onion }),
    renderThumbnail: (index: number) => <FrameThumbnail doc={rawDoc!} index={index} variantId={variant} source={thumbnailSource} cache={frameCache} />,
    timelineHeight: (timeline: number) => adjust({ timeline }),
    selectTimeline: (index: number, layerId?: LayerId) => selectTimelineCell(index, layerId),
    moveTool: () => pickTool("move", true),
    favorite: (hex: string) => setColorPrefs((old) => ({ ...old, favorites: toggleFavorite(old.favorites, hex) })),
    addRamp: (colors: string[]) => editDocument((doc) => appendUniqueColors(doc, colors), tabId, label("添加色阶", "Add palette ramp")),
    gradientRamp: (ramp: string) => {
      patchBrush({ ramp }, "gradient");
      pickTool("gradient");
      tell(label("已将色阶用于渐变工具", "Applied ramp to the gradient tool"));
    },
    shadingRamp: (ramp: string) => {
      patchBrush({ ramp, shadeMode: "ramp" }, "shade");
      pickTool("shade");
      tell(label("已设为明暗色带并切换至明暗笔", "Applied shading ramp and switched to Shade tool"));
    },
    openColor: (secondary: boolean) => showModal({ kind: "color", target: secondary ? "bg" : "fg" }),
    openFx: (layerId: LayerId) => showModal({ kind: "liveFx", layerId }),
    paperDoll: (change: PaperDollChange) => {
      editDocument(() => change.doc, tabId, label("纸娃娃换装", "Paper doll outfit"));
      patchEditor({ variant: change.variantId });
    },
    exportSlots: () => showModal({ kind: "export", slotItems: true }),
    selectTab: (tab: InspectorTab) => selectInspector(tab),
    edit: (apply: (doc: PixelDocument) => PixelDocument | Result<PixelDocument>, title?: string) => { editDocument(apply, tabId, title); },
    // Capture the owner before decoding. Stable handlers otherwise follow the next active tab.
    beginPaletteImport: () => ({
      error: fail,
      edit: (apply: (doc: PixelDocument) => PixelDocument | Result<PixelDocument>) => {
        const current = tab(tabId);
        if (!current || !active) return;
        if (current.revision !== active.revision || current.history.point !== active.history.point || manualEditPending(tabId)
          || agent.current(tabId) || closeState.current.closing === tabId || closeState.current.quitting) {
          tell(label("工程已变化或正在处理其他操作，色板未导入。请重试。",
            "The project changed or is busy. Please import the palette again."), true, { tabId });
          return;
        }
        editDocument(apply, tabId, label("导入调色板", "Import palette"));
      },
    }),
    error: (error: unknown) => { fail(error); },
    selectLayer: (id: LayerId, toggle?: boolean, range?: boolean, order?: LayerId[]) => selectLayer(id, toggle, range, order),
    layerAction: (action: LayerAction, ids?: LayerId[]) => layerAction(action, ids),
    runLayerCommand: (command: LayerCommand, id?: LayerId, ids?: LayerId[]) => runLayerCommand(command, id, ids),
    appendLayer: (group?: boolean) => appendLayer(group),
    patchLayerList: (patch: LayerListState) => patchEditor(patch),
    setVariant: (id: string | null) => {
      if (practiceStep) setPlaying(false);
      patchEditor({ variant: id });
    },
    setLiveRecolor: (value: boolean) => patchEditor({ liveRecolor: value }),
    choose: (color: string, secondary: boolean, remember?: boolean) => pickColor(color, secondary, remember),
    editColor: (index: number) => showModal({ kind: "color", target: index }),
    selectColor: (color: string) => selectColor(color),
    editVariant: (id?: string) => showModal({ kind: "variant", id }),
    renameLayer: (id: LayerId | null) => renameLayer(id),
    importReference: (file: File) => importReference(file),
    solo: (id: LayerId) => soloLayer(id),
    settleLayerEdit: () => settle(),
  });
  const materialPanelOpen = !focus && sidebarOpen && inspectorTab === "light";
  // The inspector can close without changing where the next stroke goes.
  const showMaterialTarget = !!doc?.material3d || editChannel !== "diffuse" || lighting || (canLight && materialPanelOpen);
  const materialEnabled = editing3D ? !!target : paintChannel === "diffuse" || !!doc && materialChannelEnabled(doc, paintChannel);
  const materialControls = useMemo<MaterialControls>(() => ({
    is3D: editing3D, channel: editChannel, enabled: materialEnabled, canLight, trial: normalTrial.active,
    display: materialDisplay, brush: editor?.normalBrush ?? "direction",
    select: actions.editChannel, open: actions.showMaterial, setDisplay: actions.setMaterialDisplay, setBrush: actions.setNormalBrush,
  }), [editing3D, editChannel, materialEnabled, canLight, normalTrial.active, materialDisplay, editor?.normalBrush, actions]);
  const tourPanel = tourOpen && (
    <LazyOnboardingTour key={noDoc ? "home" : "editor"} home={noDoc} material3d={!!doc?.material3d} firstRun={tour.firstRun} locale={settings.locale}
      onComplete={finishTour} onStartTour={openTour} onSample={(signal, mode) => openSample("fox", { signal, mode })} onHeart={startHeartPractice} />
  );
  const home = <ProjectHome
    welcome={tour?.firstRun && <OverlayBoundary close={() => setTour(null)}>{tourPanel}</OverlayBoundary>}
    recentFiles={settings.recentFiles}
    pending={recoverySnapshots}
    onRecover={() => showModal({ kind: "recovery" })}
    runtime={runtime}
    shortcut={shortcut}
    onNew={() => keys.new()}
    onOpen={() => { dismissHome(); keys.open(); }}
    onOpenRecent={(path) => { dismissHome(); void openFromHistory({ path }); }}
    onRecentActions={showRecentActions}
    onSample={openSample}
    onError={(error) => { dismissHome(pendingModal); fail(error); }}
    onTemplate={createTemplate}
  />;
  // Before a workspace is selected, use the current project's folder or the unsaved workspace.
  const hubLintKey = hubMounted ? pathKey(hub.root ?? parentDirectory(active?.path) ?? "") : "";
  // The drawer takes over Escape once both the entrance frames and its module are ready.
  const pendingHub = hubOpen && !menu && !modal && !macro && !paletteOpen && !historyAnchor && !nativeDialog
    && <PendingPanel close={closeHub} />;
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
        overlayBlocked={Boolean(menu || modal || macro || historyAnchor || paletteOpen || nativeDialog || splashOpen || tourModalOpen
          || manualAgentCopy !== null)}
        onUndo={keys.undo}
        onRedo={keys.redo}
        onToggleHistory={toggleHistory}
        onToggleTheme={(anchor) => toggleAppearance(anchor)}
        onOpenUpdate={openUpdateDialog}
        onToggleHub={keys.projectHub}
        agentCount={agent.drawings.size} agentReadOnly={agentReadOnly}
        onOpenAgent={() => showModal({ kind: "agentConnect" })}
        onSync={requestSync}
        onExport={practiceExport ? exportCurrentPng : keys.export}
        onMinimize={handleWindowMinimize}
        onToggleMaximize={handleWindowToggleMaximize}
        onClose={handleWindowClose}
      />
      {practiceVisible && <OverlayBoundary close={exitPractice}>
        <LazyOnboardingTour practice={practiceStep} locale={settings.locale} onComplete={exitPractice}
          playing={playing} onTogglePlay={canPreviewFox ? togglePlayback : undefined} swatches={foxGuide?.swatches} onVariant={actions.setVariant}
          onRestorePalette={foxGuide?.canRestore ? restoreFoxPalette : undefined}
          onPlayAll={practiceStep === "play" && motionRange && motionRange.from === motionRange.to
            ? playAllFoxFrames : undefined}
          heart={heartGuide ? {
            progress: heartGuide, tool, choose: chooseHeartInk,
            undo: canUndo ? keys.undo : undefined,
            refBoardOpen,
            referenceCue: !!referenceCell,
            toggleRefBoard: () => setRefBoardOpen(!refBoardOpen),
          } : undefined}
          onExport={exportCurrentPng} />
      </OverlayBoundary>}
      <div className={"workspace" + (noDoc ? " home-mode" : focus || !sidebarOpen ? " focus-mode" : "")}>
        {!hubVisible && pendingHub}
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
              closeHub();
            }}
          />
          <div className="hub-dock">
            <OverlayBoundary close={closeHub} fallback={<div className="pp-hub-loading" role="status">
              {hubVisible && pendingHub}
              {label("正在加载…", "Loading…")}
            </div>}>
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
                lintDraft={hubLintDrafts.get(hubLintKey)}
                onLintDraftChange={patch => setHubLintDrafts(previous =>
                  new Map(previous).set(hubLintKey, { ...previous.get(hubLintKey), ...patch }))}
                lintTarget={active && { id: active.id, revision: active.revision, frame: active.activeFrame, synced }}
                onLintCurrent={doc && active ? async (rules, signal) => {
                  const { tryRunDocumentLint } = await import("./core/lintRunner");
                  const result = await tryRunDocumentLint(doc, rules, active.path ?? doc.name, synced, signal);
                  return result.ok ? { ...result.value, tabId: active.id } : result;
                } : undefined}
                onLintWorkspace={runtime && hub.root ? (rules) => bridge.validateWorkspace(hub.root!, rules) : undefined}
                onJumpViolation={(path, issue, id) => { void openHubProject(path, issue, id).catch(fail); }}
                onClose={closeHub} locale={settings.locale} />
            </OverlayBoundary>
          </div>
        </div>}
        {!noDoc && <ToolRail locale={settings.locale} tool={tool} fg={brushFg} bg={bg} hasStamp={hasStamp} modeFor={modeFor}
          activate={actions.activate} select={actions.selectTool} menuCommand={menu?.items[0]?.commandId}
          swap={actions.swapColors} shortcut={toolShortcut} showMenu={actions.showMenu}
          color={actions.railColor} />}
        <main className={"editor" + (noDoc ? " editor-empty" : focus ? " editor-focus" : "")}>
          {!noDoc && <div className="docbar" data-has-activity={hasActivity || undefined}>
            <DocTabStrip
              tabs={state.tabs}
              activeTabId={tabId}
              hasActivity={hasActivity}
              stripRef={strip}
              agentDrawings={agent.drawings}
              agentCompletedTabs={agent.completedTabs}
              agentAssigned={agent.assigned}
              agentWriteChoices={agentWriteChoices}
              menuTabTarget={menu?.tabTarget}
              displayTabName={displayTabName}
              tabDescription={tabDescription}
              renderIndicators={projectIndicators}
              onWheel={scrollToolbar}
              onSwitch={switchDocument}
              onClose={requestClose}
              onReorder={reorderTabs}
              onContextMenu={openTabContextMenu}
              onReviewApproval={viewAgentApproval}
            />
            {projectListButton()}
            <IconButton icon={Plus} title={shortcutTitle(label("新建标签", "New tab"), "new")} className="tab-add" click={keys.new} />
            <div className="canvas-actions">
              {doc?.material3d && active && <IconButton icon={Box} title={label("3D 材质视图", "3D material view")}
                active={showMaterial3D} click={toggleMaterialView} />}
              {drawing?.kind === "stream" && drawing.info.brushes &&
                <Suspense fallback={null}><LazyAgentBrushControls key={drawing.streamId} brushes={drawing.info.brushes} layers={drawing.strokes.preview.layers}
                  selection={brushSelection(tabId, drawing.streamId)}
                  onStop={brushId => stopAgentBrush(tabId, drawing.streamId, brushId)} /></Suspense>}
              {drawing && <DrawingActions actions={drawingActions(tabId, drawing)} />}
              {activeFilter
                ? <button className="pp-panel-btn doc-filter-cancel" type="button" onClick={() => activeFilter.abort()}
                    aria-label={label("取消滤镜", "Cancel filter")}
                    data-tip={label("正在处理滤镜，取消后会保留原图。", "Processing a filter. Cancel to keep the original pixels.")}>
                    <X size={13} aria-hidden /><span>{label("取消滤镜", "Cancel filter")}</span>
                  </button>
                : doc && !drawing && <span className="mono doc-dimensions">{doc.width}×{doc.height}</span>}
              <div className="canvas-action-list" ref={canvasShortcuts}>
                {viewOptions.filter(item => item.quick).map(({ text, icon: Icon, checked, disabled, children, action }) =>
                  children ? <button key={text} type="button" className="icon-button" disabled={disabled}
                    data-canvas-menu={text} aria-haspopup="menu" aria-expanded={menu?.anchor?.dataset.canvasMenu === text}
                    data-active={checked || undefined} aria-label={text} aria-description={children.find(item => item?.checked)?.text}
                    data-tip={text} onClick={event => showMenu(event.currentTarget, children)}><Icon aria-hidden /></button>
                  : <IconButton key={text} icon={Icon} title={text} active={checked} disabled={disabled} click={() => action?.()} />)}
              </div>
              <button type="button" className="icon-button canvas-more" aria-haspopup="menu"
                aria-expanded={!!menu?.anchor?.classList.contains("canvas-more")}
                data-active={!!wrapStatus || viewOptions.some(item => !item.quick && item.checked) || undefined}
                data-quick-active={viewOptions.some(item => item.quick && item.checked) || undefined}
                aria-label={label("画布选项", "Canvas options")} data-tip={label("画布选项", "Canvas options")}
                onClick={event => openCanvasOptions(event.currentTarget)}><Ellipsis aria-hidden /></button>
              {!focus && <IconButton icon={PanelRight} title={label("显示或隐藏检查器", "Toggle inspector")}
                active={sidebarOpen} click={() => setSidebarOpen(!sidebarOpen)} />}
              <IconButton icon={Focus} className="canvas-focus" title={shortcutTitle(label("专注模式", "Focus mode"), "focus")} active={focus} click={keys.focus} />
            </div>
          </div>}
          {active && doc && editor ? <>
            <div className="stage-shell" ref={canvasLayout.stage} data-split-dock={active.splitView.enabled || showMaterial3D ? canvasLayout.dock : undefined}
              data-heart-reference={heart && refBoardOpen ? true : undefined}>
              <div ref={canvasLayout.panes} className={"drawing-layout" + (active.splitView.enabled ? " has-split" : showMaterial3D ? " has-material" : "")}
                onPointerDownCapture={() => {
                  // Both the raster canvas and the 3D model snapshot the brush on pointer down.
                  const field = document.activeElement;
                  if (field instanceof HTMLInputElement && field.closest(".tool-number")) flushSync(() => field.blur());
                }}
                style={{ "--split": (1 - canvasLayout.ratio) * 100 + "%" } as CSSProperties}>
              <PanelBoundary key={"canvas-" + tabId} name={label("画布", "Canvas")} onError={() => setPlaying(false)}>
              <Drawing key={"drawing-" + tabId} ref={view} agentJob={drawing} onBeginEdit={() => agent.interrupt(tabId)}
                markedBrush={drawing?.kind === "stream" ? brushSelection(tabId, drawing.streamId).id : undefined}
                materialCursor={showMaterial3D ? editor.materialCursor : undefined}
                referenceImages={refImages} doc={doc} frame={frame} layer={layer} target={target}
                editChannel={editChannel} editing3D={editing3D}
                viewport={active.viewport} onViewport={(viewport) => patchTab(tabId, (tab) => ({ ...tab, viewport }))}
                onZoom={setZoom} pixels={displayPixels} patch={dialogPixels || surfaceBytes ? undefined : rendered.patch}
                sample={lighting && lightingInk ? lightingInk.pixels : normalBase} variantId={variant} picker={colorPrefs.picker}
                regionSample={editing3D ? rendered.diffuse : undefined}
                normalDisplay={normalDisplay} normalBrush={editor.normalBrush}
                material={material} materialColor={materialColor} lit={lit} pbr={editor.pbr} lighting={lighting}
                onPbr={(pbr) => patchEditor({ pbr })} valueCheck={active.valueCheck}
                tool={tool} fg={brushFg} bg={bg} brush={brush} eraserBrush={eraserBrush}
                allowSoftBrush={editChannel === "diffuse"}
                onTolerance={(tolerance, source) => patchBrush({ tolerance }, source)}
                onBrushSize={(size, tool) => patchBrush(tool === "spray" || tool === "jumble" ? { sprayRadius: size } : { width: size }, tool)}
                grid={editor.grid} checker={canvasChecker} space={space}
                onPickLayer={layerPick !== null ? pickLayerAt : undefined}
                symmetry={editor.symmetry} onSymmetry={(symmetry) => patchEditor({ symmetry })}
                guides={editor.guides} onGuides={(guides) => patchEditor({ guides })}
                context={context}
                controlBarDock={active.splitView.enabled || showMaterial3D ? undefined : canvasLayout.dock} fitShortcut={shortcut("fit")}
                deselectShortcut={shortcut("deselect")}
                frameDiff={frameDiffData?.overlay ?? null}
                tile={editor.tile} frameCache={frameCache} onion={canvasOnion}
                playing={playing} selection={selection} floating={floating} onPause={() => setPlaying(false)}
                move={move} onBeginMove={beginLayerMove} onMove={commitLayerMove} onMoveError={fail}
                onColor={pickColor} onHover={updateHover} onPointerActionChange={setPointerAction} onSelect={setSelection} onDraft={setDraft}
                onStampBox={takingStamp ? box => box ? captureStamp(box) : setStampRequest(null) : undefined}
                onPaint={paintCanvas}
                stamp={stamp} onTiles={(sample) => {
                  const set = doc.tilesets?.find(item => item.id === sample.tilesetId);
                  if (set) patchEditor({ tiles: { ...selectTileset(editor.tiles, set), stamp: sample.stamp, mode: "stamp" } });
                }} onDocumentDraft={setDocumentDraft}
                onTilePaint={(base, draft) => editDocument(current => tryMergeTileStroke(current, base, draft), tabId,
                  label("绘制瓦片", "Paint tiles"))} onText={placeText} onError={fail}
                selectionOptions={selectionOptions} onBeginFloat={(copy) => beginFloat(false, copy)} onFloat={setFloat} onDropFloat={dropFloat}
                onReferencePreview={setReferenceDraft} onReferenceMove={(id, x, y) => editDocument((doc) => tryTransformReferenceLayer(doc, id, { x, y }))}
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
              {showMaterial3D && doc.material3d && <PanelBoundary key={"mat-" + tabId} name={label("材质视图", "Material view")}>
                <Suspense fallback={null}><LazyMaterial3DPanel doc={doc} settings={reliefSettings ?? doc.material3d} sessionKey={editor.materialSession}
                  tile={editor.materialTile ?? 0} selectTile={materialTile => patchEditor({ materialTile })}
                  paintKey={!editing3D || playing || floating ? null : target} paint={paintOnSurface}
                  locate={materialCursor => { if (materialCursor !== editor.materialCursor) patchEditor({ materialCursor }); }}
                  onError={message => tell(message)} onExport={() => showModal({ kind: "materialExport" })}
                  onHide={() => patchEditor({ materialHidden: true })} /></Suspense>
              </PanelBoundary>}
              {active.splitView.enabled && <>
                <div className="split-divider" role="separator" aria-orientation="vertical" tabIndex={0}
                  aria-label={label("调整分屏比例", "Resize split view")}
                  aria-valuemin={Math.round(canvasLayout.minimum * 100)} aria-valuemax={Math.round(canvasLayout.maximum * 100)}
                  aria-valuenow={Math.round(canvasLayout.ratio * 100)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && splitDrag.current && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                      event.preventDefault(); event.stopPropagation();
                      finishSplitDrag(event.currentTarget, splitDrag.current.pointerId, true);
                      return;
                    }
                    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                    event.preventDefault(); event.stopPropagation();
                    const next = event.key === "Home" ? 0 : event.key === "End" ? 1
                      : canvasLayout.ratio + (event.key === "ArrowLeft" ? -0.05 : 0.05);
                    changeSplit({ ...active.splitView, ratio: canvasLayout.constrain(next) });
                  }}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || splitDrag.current) return;
                    event.currentTarget.focus({ preventScroll: true });
                    event.currentTarget.setPointerCapture(event.pointerId);
                    splitDrag.current = { pointerId: event.pointerId, ratio: active.splitView.ratio };
                  }}
                  onPointerUp={event => finishSplitDrag(event.currentTarget, event.pointerId, false)}
                  onPointerCancel={event => finishSplitDrag(event.currentTarget, event.pointerId, true)}
                  onLostPointerCapture={event => finishSplitDrag(event.currentTarget, event.pointerId, true)}
                  onPointerMove={(event) => {
                    if (splitDrag.current?.pointerId !== event.pointerId || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
                    if (bounds.width) changeSplit({ ...active.splitView, ratio: canvasLayout.constrain((event.clientX - bounds.left) / bounds.width) });
                  }} />
                <Suspense fallback={null}>
                  <LazySplitViewport pixels={compared?.width === doc.width && compared.height === doc.height ? compared.pixels : rendered.diffuse}
                    live={!compared && drawing ? { job: drawing, doc, frame, variant } : undefined}
                    width={doc.width} height={doc.height} pbrPixels={lit} view={active.splitView} space={space}
                    onViewChange={changeSplit} locale={settings.locale} />
                </Suspense>
              </>}
              </PanelBoundary>
              </div>
              {/* End in-progress scrubs and input drafts when switching between the lesson and regular ink. */}
              <ToolControls key={heart ? "heart-" + tabId : "regular"} tool={tool}
                material={showMaterialTarget ? materialControls : undefined} materialPanelOpen={materialPanelOpen}
                context={context} library={brushLibrary} setLibrary={setBrushLibrary}
                fg={brushFg} bg={bg} swapColors={actions.swapColors}
                picker={colorPrefs.picker} skinPicker={!!variant && paintChannel === "diffuse"} changePicker={actions.changePicker}
                move={move} setMove={setMove} moveSelectedOnly={moveSelectedOnly} onMoveAuto={actions.onMoveAuto}
                moveCount={picked.ids.length} frameCount={frameRange.length} brush={brush} changeBrush={actions.changeBrush} customPattern={actions.customPattern}
                editRamp={actions.editRamp} selection={selection} floating={floating} transform={actions.transform}
                transformTitle={transformTitle} canTransform={!transformBlocked} agentSelection={agentSelection}
                selectionOptions={selectionOptions} changeSelection={actions.changeSelection}
                onTool={actions.selectTool} onManageBrushes={actions.manageBrushes} onCaptureBrush={actions.captureBrush}
                stampLibraryOpen={modal?.kind === "brushes"}
                onText={actions.pixelText} stamp={stamp} takingStamp={takingStamp} captureLabel={stampCaptureLabel(true)} shortcut={shortcut}
                mode={editor.annotation} annotationName={editor.annotationName} hold={editor.hold} onMode={actions.annotationMode}
                onName={actions.annotationName} onHold={actions.annotationHold}
                zoom={zoom} view={canvasActions} showMenu={actions.showMenu}
                dock={canvasLayout.dock} />
              {/* Keep a loaded personal reference and the lesson board independent across tab switches. */}
              {regularBoardOpen && (
                <OverlayBoundary close={() => setRegularBoardOpen(false)}>
                  <LazyReferenceBoard open={!heart} nativeDrop={!heart ? referenceDrop : undefined}
                    onClose={() => { setRegularBoardOpen(false); view.current?.focus(); }}
                    onPickColor={pickColor} readNativeImage={runtime ? readPixels : undefined} copiedImage={() => internalClipboard.current} />
                </OverlayBoundary>
              )}
              {practiceRefImage && (
                <OverlayBoundary key={practice?.tabId} close={() => setRefBoardOpen(false)}>
                  <LazyReferenceBoard open={!!heart && refBoardOpen} nativeDrop={heart && refBoardOpen ? referenceDrop : undefined}
                    presetImage={practiceRefImage} presetCell={referenceCell} onPresetViewChange={setPresetView}
                    onClose={() => { setRefBoardOpen(false); view.current?.focus(); }}
                    onPickColor={pickColor} readNativeImage={runtime ? readPixels : undefined} copiedImage={() => internalClipboard.current} />
                </OverlayBoundary>
              )}
            </div>
            <div className="timeline-host" hidden={focus} ref={timelineHost} onPointerDownCapture={settle} onFocusCapture={settle}>
              <PanelBoundary key={"frames-" + tabId} name={label("时间轴", "Timeline")} onError={() => setPlaying(false)}>
              <Suspense fallback={<div className="timeline-placeholder" style={{ height: timelineHeight }} />}>
              {paintReady ? <LazyTimeline key={"timeline-" + tabId} locale={settings.locale} doc={doc} frameIndex={frame} activeLayerId={doc.layers[layer].id}
              temporaryAudio={editor.temporaryAudio} onTemporaryAudioChange={actions.temporaryAudio}
              agentJob={drawing} variantId={variant}
              bindings={bindings}
              playing={playing} selectedTagId={editor.timelineTag} onionEnabled={editor.onionEnabled !== onionHeld} onionSettings={editor.onion} onionHoldKey={shortcut("holdOnion")} projectPath={active.path}
              onFrameRange={updateFrameRange} onSelect={actions.selectTimeline} onDocumentChange={actions.documentChange}
              onReviewAlignment={actions.reviewAlignment}
              onPlayingChange={actions.playingChange}
              onSelectedTagChange={actions.selectedTagChange}
              loop={previewLoop} onLoopChange={actions.loopChange}
              speed={editor.previewRate ?? 1} onSpeedChange={actions.speedChange}
              zoom={editor.timelineZoom ?? 1} onZoomChange={actions.zoomChange}
              collapsed={focus || timelineCollapsed} onCollapseChange={actions.collapseChange}
              dropped={droppedFrames}
              onOnionChange={actions.onionChange}
              renderThumbnail={actions.renderThumbnail} height={timelineHeight} onHeightChange={actions.timelineHeight} />
                : <div className="timeline-placeholder" style={{ height: timelineHeight }} />}
              </Suspense>
              </PanelBoundary>
            </div>
          </> : <PanelBoundary name={label("主页", "Home")}><Suspense fallback={null}>{home}</Suspense></PanelBoundary>}
        </main>
        {!focus && sidebarOpen && doc && editor && active && <PanelBoundary key={"inspector-" + tabId} name={label("属性", "Inspector")} onError={() => setPlaying(false)}>
          <Inspector key={tabId} layout={layout} adjust={adjust} moveTool={actions.moveTool} doc={doc} frame={frame} layer={layer} pixels={rendered.diffuse}
          agentJob={drawing} litPreview={lighting ? lit : null} blankPreview={rendered.diffuse === blank} frameCache={frameCache}
          valueCheck={active.valueCheck} themeChecker={settings.themeChecker} shortcut={shortcut}
          locale={settings.locale} paintReady={paintReady} recentColors={colorPrefs.recent}
          favorites={colorPrefs.favorites} favorite={actions.favorite}
          addRamp={actions.addRamp}
          setGradientRamp={actions.gradientRamp}
          setShadingRamp={actions.shadingRamp}
          openColor={actions.openColor}
          openFx={actions.openFx}
          onPaperDoll={actions.paperDoll}
          exportSlots={actions.exportSlots}
          fg={brushFg} bg={bg} variant={variant} liveRecolor={editor.liveRecolor}
          tab={inspectorTab}
          scrollPositions={editor.inspectorScroll} selectTab={actions.selectTab} edit={actions.edit} error={actions.error} selectLayer={actions.selectLayer}
          beginPaletteImport={actions.beginPaletteImport}
          selectedIds={picked.ids} layerAction={actions.layerAction} runLayerCommand={actions.runLayerCommand} appendLayer={actions.appendLayer}
          layerList={layerList} layerListState={layerListState} patchLayerList={actions.patchLayerList} layerCommands={layerCommands}
          setVariant={actions.setVariant} setLiveRecolor={actions.setLiveRecolor}
          choose={actions.choose} editColor={actions.editColor} selectColor={actions.selectColor}
          editVariant={actions.editVariant} renamingLayer={editor.renamingLayer} locatedLayer={editor.locatedLayer} renameLayer={actions.renameLayer}
          importReference={actions.importReference} solo={actions.solo} settleLayerEdit={actions.settleLayerEdit} showMenu={actions.showMenu} setOpacityDraft={setOpacityDraft}
          engine={{
            variantId: variant,
            hiddenIds: editor.hidden, onSetAnnotationHidden: (id, hidden) => {
              const next = new Set(editor.hidden);
              if (hidden) next.add(id); else next.delete(id);
              patchEditor({ hidden: next });
            },
            selectedId: editor.annotationId, onSelectAnnotation: selectEngineAnnotation,
            onLocateAnnotation: locateAnnotation,
            overlayVisible: editor.annotationsVisible, onOverlayVisibleChange: (annotationsVisible) => patchEditor({ annotationsVisible }),
            onMetadataChange: changeMetadata, projectPath: active.path, selectedFrameIds: frameRange,
            onBeginFrameEdit: playing ? () => changeCell(frame) : undefined,
            onFrameEventsChange: (frameId, events) =>
              editDocument((doc) => ({ ...doc, frames: doc.frames.map(f => f.id === frameId ? { ...f, events } : f) })),
            syncing: currentSync?.running, onManageProfiles: keys.export, onSyncProfiles: requestSync,
            onAutoSyncChange: (id, enabled) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.map((profile) =>
              profile.id === id ? { ...profile, autoSyncOnSave: enabled } : profile) })),
          }}
          tile={inspectorTab === "tile" ? <><section className="inspector-card"><div className="grid-shape"><h2><Grid3X3 aria-hidden="true" />{label("网格形态", "Grid shape")}</h2>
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
              onDocumentChange: (next, title) => editDocument(() => next, tabId, title) }} /></> : null}
          lighting={inspectorTab === "light" ? <>
            {doc.material3d && <SegmentedControl size="sm" fullWidth ariaLabel={label("材质工作区", "Material workspace")}
              value={editing3D ? "surface" : "sprite"} options={[
                { value: "surface", label: label("3D 材质", "3D material") },
                { value: "sprite", label: label("2D 精灵光照", "2D sprite lighting") },
              ]} onChange={next => switchMaterialWorkspace(next === "sprite")} />}
            {editing3D ? <LazyMaterialInspector key={tabId} doc={doc} controls={materialControls} normal={editor.materialNormal ?? FLAT_NORMAL_COLOR}
              setNormal={materialNormal => patchEditor({ materialNormal, normalBrush: "direction" })}
              scalar={scalarValue} setScalar={n => setFg(formatColor(packRgba(n, n, n, 255)))}
              setSource={setNormalSource} hasSelection={!!selection?.bounds.w}
              copyHeight={scope => { void copyHeightNormals(scope).catch(fail); }}
              previewStrength={strength => setReliefDraft(strength === null ? null : { doc, strength })}
              setStrength={strength => editDocument(prev => prev.material3d
                ? { ...prev, material3d: { ...prev.material3d, strength } } : prev, tabId, label("法线起伏", "Normal strength"))} />
            : lightView && <LazyPbr doc={spriteDoc ?? doc} controls={materialControls} pixels={lit ?? materialFrame?.diffuse ?? rendered.diffuse}
            previewError={normalTrial.error ?? lightingError} trial={normalTrial}
            view={lightView} onViewChange={(pbr, normalBrush) => {
              if (pbr.channel !== lightView.channel && !settle()) return;
              patchEditor({ pbr, ...(normalBrush && { normalBrush }) });
            }} onNormalsGenerated={(next, title) => {
              // The worker may finish before pointer-up or before React renders a tab change.
              const latest = tab();
              if (!latest || latest.id !== tabId || latest.doc !== active.doc || latest.revision !== active.revision
                || latest.activeFrame !== frame || latest.activeLayer !== layer) return;
              if (manualEditPending(tabId)) {
                tell(label("正在编辑，已取消生成法线。", "Normal generation cancelled during editing."), false, { tabId });
                return;
              }
              editDocument(current => spriteBase && spriteDoc ? applySpriteLighting(current, spriteDoc, next) : next, tabId, title);
            }} onDocumentChange={(apply, title) => {
              normalTrial.setActive(false);
              if (!settle()) return;
              const change = !spriteBase ? apply : (current: PixelDocument) => {
                const view = spriteBaseView(current);
                const changed = apply(view);
                if ("ok" in changed && !changed.ok) return changed;
                return applySpriteLighting(current, view, "ok" in changed ? changed.value : changed);
              };
              if (editDocument(change, tabId, title) && !editor.materialDisplay && paintChannel === "normal"
                && !doc.normalMap.cels[doc.frames[frame].id] && !materialChannelEnabled(doc, "normal")) {
                patchEditor({ materialDisplay: "overlay" });
              }
            }} />}
          </> : null} />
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
        busy={!!currentSync?.running} cursorRef={cursorStatus} width={doc?.width ?? 1}
        pixels={normalTrial.pixels ?? normalBytes ?? material ?? rendered.diffuse}
        pixelLabel={editChannel === "normal" && (normalBytes || normalTrial.pixels) ? label("法线", "Normal")
          : editChannel !== "diffuse" && (material || editing3D) ? label("材质通道", "Material channel") : undefined}
        switchLanguage={() => changeSettings({ ...settingsRef.current, locale: settingsRef.current.locale === "zh-CN" ? "en-US" : "zh-CN" })}
        onReview={() => openSaves(tabId)} onSelect={switchDocument} onRetrySync={syncProfiles}
        onManage={profileId => showModal({ kind: "export", profileId })}
        openActions={openActions} onRetrySave={(id, as, path) => { void saveDocument(id, as, path); }}
        onDismiss={issue => setIssues(previous => previous.filter(item => item !== issue))} />
    </div>
    {modal?.kind !== "home" && <Popup menu={menu} close={closeMenu} isCurrent={menuIsCurrent}
      ariaLabel={contextTab ? displayTabName(contextTab) : undefined} badges={projectBadges}
      liveItems={projectListOpen ? projectApprovals() : undefined} />}
    <PixelTooltipHost />
    {quitNotice}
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
    {tourModalOpen && <ModalBoundary kind="tour" close={() => setTour(null)}>{tourPanel}</ModalBoundary>}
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
    {updateState.kind === "available" && !practiceVisible && !historyPopup.displayed && !stampShelf.displayed
      && !(showConflicts && conflicts.length) && shouldShowUpdateToast({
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
    {paletteOpen && <ModalBoundary kind="palette" close={() => setPaletteOpen(false)}>
      <LazyCommandPalette mode={paletteOpen} items={paletteItems} locale={settings.locale} bindings={bindings}
        onMode={openPalette} onClose={selection => {
          setPaletteOpen(false);
          // Reveal a chosen location or project. Cancelling search keeps the drawer open.
          if (hubOpen && selection && (paletteOpen === "navigate" || selection.kind === "project")) {
            setHubOpen(false);
            view.current?.focus();
          }
        }} />
    </ModalBoundary>}
    {active && historyPopup.displayed === active.id && <OverlayBoundary close={closeHistory}
      fallback={historyAnchor && <PendingPanel anchor={historyAnchor} close={closeHistory} />}>
      <LazyHistory panelRef={historyPopup.ref} closing={historyPopup.closing}
        history={active.history} snapshots={active.historySnapshots} comparingSlot={comparingSlot}
        locale={settings.locale} anchor={historyAnchor} onJump={drawing ? undefined : jumpHistory}
        onRestorePoints={runtime ? keys.restorePoints : undefined}
        onCompareSnapshot={setComparingSlot} onClose={closeHistory}
        onSaveSnapshot={(slot) => {
          const { width, height } = active.doc;
          updateWorkspace((state) => setTabSnapshot(state, active.id, slot, { width, height, pixels: rendered.diffuse,
            frameIndex: frame, timestamp: Date.now(), label: active.doc.name }));
        }} />
    </OverlayBoundary>}
    <ModalBoundary kind={modal?.kind === "motionPreview" ? "motion" : modal?.kind ?? (macro ? "macro" :
      stampShelf.displayed === tabId ? "brushes" : "none")}
      close={() => { closeModal(); setMacro(null); }}>
      {modal?.kind === "home" && <Dialog title={label("主页", "Home")} icon={FolderOpen} className="project-launcher"
        close={() => menu ? closeMenu() : closeModal()}>
        {home}
        <Popup menu={menu} close={closeMenu} isCurrent={menuIsCurrent} />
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
        <p className="confirm-message" role="alert">{modal.count === modal.hiddenCount
          ? label(`将从所有帧删除 ${modal.count} 个隐藏图层。`,
            `This removes ${modal.count} hidden ${modal.count === 1 ? "layer" : "layers"} from all frames.`)
          : label(`所选图层包含 ${modal.hiddenCount} 个隐藏图层，删除会影响所有帧。`,
            `The selection includes ${modal.hiddenCount} hidden ${modal.hiddenCount === 1 ? "layer" : "layers"}. Deletion affects all frames.`)}</p>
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
        issues={issues} save={writeDocument} syncSaved={profiles.syncSavedBatch} reload={reloadTabFromDisk} onClose={closeModal} />}
      {modal?.kind === "agentConnect" && <LazyAgentConnect
        onCopyText={copyAgentText}
        drawings={agent.drawings} drawingActions={drawingActions} onReveal={id => { closeModal(); if (id !== tabId) switchDocument(id); }}
        onClose={closeModal} onDemo={tryAgentDrawing} active={active} tabs={state.tabs} displayTabName={displayTabName}
        assigned={agent.assigned} onAssign={agent.assign}
        speed={agent.speed} onChangeSpeed={agent.changeSpeed} readOnly={agentReadOnly}
        onReadOnlyChange={(value) => {
          agentReadOnlyRef.current = value;
          setAgentReadOnly(value);
          if (value) {
            invalidateAgentApprovals(null);
            agent.interruptAll();
          }
        }}
        agentLockedTabs={agentLockedTabs} onToggleTabLock={setAgentTabLock}
        writeScopes={agentScopes} selectedFrameIds={frameRange} onWriteScopeChange={setAgentWriteScope}
        agentConfirmWrites={agentConfirmWrites} onAgentConfirmWritesChange={changeAgentConfirmWrites}
        brushLimit={brushLimit} onBrushLimitChange={changeBrushLimit} onStopBrush={stopAgentBrush} brushSelection={brushSelection}
        scopedApproval={scopedApproval} onScopedApprovalChange={changeScopedApproval}
        requiresScopedApproval={id => resumeTargets.current.has(id)}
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
            ? label("请在原工程中重新生成动力学预览。", "Regenerate the motion preview in the original project.")
            : modal?.kind === "sprites"
            ? label("请在原工程中重新打开素材库。", "Reopen the sprite library in the original project.")
            : label("请在原工程中重新打开此工具。", "Reopen this tool in the original project.")}</p>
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
      {macro && <LazyMacro initial={macro.action} doc={macro.tabId === tabId ? doc : null} variant={variant} library={macroLibrary} onLibraryChange={storeActions}
        onOrganizeAssets={() => { setMacro(null); showModal({ kind: "stylePipeline" }); }}
        groups={groups} closeRequest={macroCloseRequest} onSaveFile={saveMacroFile} onRunCurrent={runCurrentMacro}
        onChooseFolder={() => chooseDirectory(label("选择动作宏目录", "Choose a macro folder"))}
        onReviewFolder={macros.reviewFolder} onRunFolder={runFolderMacro} onClose={() => setMacro(null)} locale={settings.locale} />}
    {modal?.kind === "new" && <SizeDialog
      defaults={settings.defaultCanvas}
      initialName={uniqueDocumentName(
        t("document.untitled"),
        state.tabs.map(tabTitle),
      )}
      chooseTemplate={createTemplate}
      createMaterial={(name, w, h, tileSize) => {
        try {
          const material = tryCreateMaterial3D(name, w, h, tileSize);
          if (!material.ok) { fail(material.error); return; }
          if (addNewCanvas(material.value.doc)) closeModal();
        } catch (error) { fail(error); }
      }}
      cancel={closeModal}
      apply={(w, h, name) => {
        if (addNewCanvas(freshDocument(name, w, h, settings.defaultCanvas.fps))) setModal(null);
      }}
    />}
    {modal?.kind === "resize" && doc && <SizeDialog doc={doc} cancel={closeModal} apply={(w, h, _, anchor) => { if (resize(w, h, anchor)) setModal(null); }} />}
    {modal?.kind === "pngSequence" && <PngSequenceDialog paths={modal.paths}
      defaultFps={Math.min(MAX_DEFAULT_FPS, settings.defaultCanvas.fps)}
      cancel={closeModal}
      separate={() => {
        setModal(null);
        void openSeparately(modal.paths).catch(fail);
      }}
      onImport={sequence => {
        if (!openCreatedCopy(sequence)) return;
        setModal(null);
        tell(label("已导入 " + sequence.frames.length + " 帧", "Imported " + sequence.frames.length + " frames"));
      }}
    />}
    {modal?.kind === "sheet" && <SheetSliceDialog initialMode={modal.mode}
      defaultFps={Math.min(MAX_DEFAULT_FPS, settings.defaultCanvas.fps)}
      cancel={closeModal}
      onImport={(sliced) => {
        if (!openCreatedCopy(sliced)) return;
        setModal(null);
        tell(label("已导入 " + sliced.frames.length + " 帧", "Imported " + sliced.frames.length + " frames"));
      }}
    />}
    {modal?.kind === "operation" && <OperationDialog kind={modal.operation} preview={previewSource} fg={fg} bg={bg} selection={selection} cancel={closeModal}
      apply={(values) => applyOperation(modal.operation, values)} />}
    {modal?.kind === "dither" && <DitherDialog cancel={closeModal} initial={brushLibrary.customDither?.matrix}
      apply={(matrix) => { patchBrush({ pattern: { kind: "custom", matrix } }); setModal(null); }} />}
    {modal?.kind === "ramp" && <TextDialog title={label("自定义色带", "Custom ramp")}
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
        preview={allowRemap ? colorPreviewSource : undefined} index={typeof target === "number" ? target : undefined}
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
        if (!editDocument((doc) => tryUpsertPaletteVariant(doc, { id, name,
          colors: doc.paletteVariants.find((skin) => skin.id === id)?.colors ?? doc.palette.slice() }))) return;
        patchEditor({ variant: id }); setModal(null);
      }} />}
    {modal?.kind === "confirm" && <ConfirmDialog key={modal.tabId} title={modal.name} path={modal.path} conflict={modal.conflict} canSave={runtime}
      recovery={modal.recovery} progress={modal.progress} cancel={closeModal} answer={(choice) => {
      if (modalRef.current === modal) setModal(null, choice);
    }} />}
    {modal?.kind === "sprites" && !staleEdit && <SpriteLibrary doc={modal.snapshot ? doc : null} title={title}
      target={modal.snapshot && { name: displayTabName(modal.snapshot), path: modal.snapshot.path }}
      captureHint={shortcutTitle(label("收藏为素材", "Capture sprite"), "captureSprite")}
      capture={modal.capture} selection={modal.snapshot?.selection ?? null}
      layerIds={modal.layerIds} frameIds={modal.frameIds} variant={modal.variant} onClose={closeModal} blank={freshDocument}
      onOpen={(project) => { if (openCreatedCopy(project)) closeModal(); }}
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
        if (!openCreatedCopy(pointCopy(snapshot, label("-副本", "-copy"), sourcePath))) return;
        setModal(null);
        tell(label("已打开还原点副本", "Restore point opened as a copy"));
      }} />}
    {modal?.kind === "recovery" && <RecoveryDialog snapshots={recoverySnapshots} initialId={modal.recoveryId}
      cancel={closeModal} refresh={refreshRecovery} resolve={recover} resume={resumeAgentCopy} readOnly={agentReadOnly} />}
    {modal?.kind === "materialExport" && active && doc?.material3d &&
      <LazyMaterialExportDialog doc={doc} path={active.path} settings={doc.material3d} chooseDirectory={chooseDirectory} close={closeModal}
        isCurrent={() => {
          const source = tab();
          return modalRef.current === modal && source?.doc === active.doc && source.path === active.path && matchesEditTarget(source, active);
        }}
        onImages={() => showModal({ kind: "export" })} onDone={message => {
          if (modalRef.current === modal && tab()?.id === active.id) closeModal();
          tell(message, false, { tabId: active.id });
        }} />}
    {modal?.kind === "export" && active && spriteExportDoc && <ExportDialog doc={spriteExportDoc} path={active.path} frame={frame} selectedTagId={editor?.timelineTag} slotItems={modal.slotItems}
      previewLoop={previewLoop} selectedFrameIds={frameRange} createdTag={newTimelineTag}
      lightingView={editor?.pbr ?? undefined} previewVariantId={variant} drawing={!!drawing}
      profileId={modal.profileId} currentPng={modal.currentPng} cancel={closeModal}
      saveProfile={(profile) => {
        const item = tab(active.id);
        if (!item || item.revision !== active.revision || item.path !== active.path) return false;
        return editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.some(({ id }) => id === profile.id)
          ? doc.exportProfiles.map((entry) => entry.id === profile.id ? profile : entry) : [...doc.exportProfiles, profile] }),
          active.id, label("保存导出预设", "Save export profile"), undefined,
          reason => recordDiagnostic("files.saveProfile", new AppError("EDIT_REJECTED", reason), active.id));
      }}
      deleteProfile={(id) => editDocument((doc) => ({ ...doc, exportProfiles: doc.exportProfiles.filter((profile) => profile.id !== id) }))}
      run={runExport} />}
    {modal?.kind === "liveFx" && previewSource && <LiveFxDialog preview={previewSource} layerId={modal.layerId}
      cancel={closeModal} apply={(liveFx) => {
        if (editDocument((doc) => tryUpdateLayer(doc, modal.layerId, { liveFx }), tabId, label("实时图层特效", "Live layer effects"))) setModal(null);
      }} />}
    {modal?.kind === "alignFrames" && !staleEdit && active && doc && <AlignFramesDialog doc={doc} selected={modal.selected} initialMode={modal.mode} cancel={closeModal}
      apply={plan => {
        const current = tab();
        if (!current || current.id !== modal.tabId || current.revision !== active.revision) return;
        if (editDocument(d => {
          const next = applyPositionPlan(d, plan, true);
          if (next === d && (plan.moves.length || plan.overBudget)) return {
            ok: false, error: new AppError(plan.overBudget ? "LIMIT_EXCEEDED" : "EDIT_REJECTED",
              label("无法对齐帧，请检查目标图层和工程像素上限。", "Frames could not be aligned. Check the target layers and project pixel limit.")),
          };
          return next;
        }, modal.tabId, label("对齐帧", "Align frames"))) closeModal();
      }} />}
    {modal?.kind === "batch" && previewSource && <BatchDialog preview={previewSource} fg={fg} bg={bg} hasSelection={!!selection} cancel={closeModal}
      apply={(scope, op) => {
        if (currentChannel.current !== "diffuse" || workspace.current.activeTabId !== tabId) return;
        if (op.kind === "filter") {
          setModal(null);
          runFilter(op.filter, op.values, scope);
        } else if (editDocument((doc) => {
          const changed = tryBatchTransformCels(doc, scope, op);
          return changed.ok ? changed.value.doc : changed;
        }, tabId, label("跨帧批量变换", "Batch cel transform"))) setModal(null);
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
    {stampShelf.displayed === tabId && (!modal || modal.kind === "brushes") && doc && active &&
      <BrushDialog key={tabId} popup={stampShelf.ref} closing={stampShelf.closing} doc={doc} fg={brushFg} bg={bg}
      current={stamp && { ...stamp, spacing: stampSettings.stampSpacing, tintMode: stampSettings.stampTint }}
      capture={() => { closeModal(); keys.captureBrush(); }} captureLabel={stampCaptureLabel(true)}
      revision={active.revision} undo={canUndo ? () => {
        const current = tab();
        if (current?.id === tabId && current.revision === active.revision) historyStep(false);
      } : undefined}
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
          if (openCreatedCopy({ ...doc, palette: colors.length ? [...colors] : doc.palette, celStore: new Map([[id, pixels]]),
            frames: [{ ...doc.frames[0], cels: { [layer]: id } }] })) setModal(null);
        }} />}
    </ModalBoundary>
    <Suspense fallback={null}>
      {resumedTab && resumeTargets.current.has(resumedTab.id) && <LazyAgentResumeDialog key={resumedTab.id}
        item={resumedTab} target={resumeTargets.current.get(resumedTab.id)!} job={agent.accepted(resumedTab.id)}
        readOnly={agentReadOnly} locked={agentLockedTabs} scope={agentScopes.get(resumedTab.id)}
        copy={copyAgentText} close={() => setResumeDialogId(null)} />}
      {manualAgentCopy !== null && <LazyAgentCopyDialog text={manualAgentCopy} shortcut={platform === "macos" ? "⌘C" : "Ctrl+C"}
        close={() => setManualAgentCopy(null)} />}
      {/* Desktop confirmation for Agent writes. Kept outside the modal slot so it
          never settles, plays or closes the editor's own dialog and works in the browser. */}
      {agentWritePrompt && !approvalsHidden && <LazyAgentApproval key={agentWritePrompt.id}
        prompt={agentWritePrompt} choices={agentWriteChoices} select={viewAgentApproval}
        hide={() => setApprovalsHidden(true)} answer={answerAgentWriteConfirmation} />}
    </Suspense>
    {filePrompt && <PanelBoundary key={filePrompt.review.path} onError={() => {
      // Settle reviewFile so choose releases the editor even when the dialog cannot mount.
      filePrompt.answer("cancel");
      tell(label("无法显示文件确认窗口，已取消本次操作。请重试。", "Could not show the file confirmation dialog. Operation cancelled. Try again."));
    }}>
      <Suspense fallback={null}><LazyFileReviewDialog {...filePrompt} /></Suspense>
    </PanelBoundary>}
  </>;
}
