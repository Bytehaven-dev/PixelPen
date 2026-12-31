import { forwardRef, Suspense, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { retryableLazy as lazy } from "./components/PanelBoundary";
import type { CSSProperties, PointerEvent } from "react";
import { Focus, Pencil, Sun } from "lucide-react";
import type { AgentDrawing } from "./core/agentDrawing";
import { useAgentFrame } from "./components/AgentDrawing";
import { AgentBrushTips } from "./components/AgentBrushTips";
import { useViewportFocus } from "./components/useViewportFocus";
import type { CompositeFrameOptions } from "./core/compositor";
import { Artwork, WrapMirror, onionArt } from "./Artwork";
import type { ArtworkPatch } from "./Artwork";
import type { MetadataOverlayProps } from "./components/MetadataOverlay";
import type { PbrLightingView, TileLightView } from "./components/TileLightPanel";
import type { TilemapPaletteView } from "./components/TilemapPalette";
import { label } from "./ui";
import { brushCenter, createBrushMask, stampBrush, visitBrushPixels } from "./core/drawing/brushes";
import type { BrushOptions } from "./core/drawing/brushes";
import { isFreehand, parseBrushRamp, validateBrushSettings } from "./core/drawing/brushPresets";
import type { BrushSettings } from "./core/drawing/brushPresets";
import { hasBrush, isSolidShape } from "./core/drawing/toolContext";
import type { ToolContext } from "./core/drawing/toolContext";
import { createPencilStroke, createTipContact } from "./core/drawing/freehand";
import { floodFill } from "./core/drawing/floodFill";
import type { FloodFillOptions } from "./core/drawing/floodFill";
import { dragTolerance } from "./core/drawing/regionEdges";
import { applyGradient } from "./core/drawing/gradient";
import { drawBezier, rasterizeBezier } from "./core/drawing/bezier";
import { isoGridLines, isoGuideSize, snapIsoLineEndpoint, snapIsoOrAxisEndpoint } from "./core/drawing/isoGrid";
import { StrokeInput, effectiveSize, strokeBatches } from "./core/drawing/strokeInput";
import type { StrokeSample } from "./core/drawing/strokeInput";
import { tryCreateBufferedCustomBrushStroke, placeStampDab, stampFootprint, validateStamp } from "./core/drawing/customBrush";
import type { BufferedCustomBrushStroke, CapturedCustomBrush, StampDab } from "./core/drawing/customBrush";
import { sprayMask } from "./core/drawing/spray";
import { createSeededRandom } from "./core/drawing/random";
import { intersectRects, rectBetween } from "./core/drawing/geometry";
import { sampleHex, sampleSource } from "./core/palette/eyedropper";
import { createNormalStroke, normalDirectionColor } from "./core/normal/brush";
import type { NormalBrushMode } from "./core/normal/brush";
import type { EditChannel } from "./core/materialControls";
import { FLAT_NORMAL_COLOR } from "./core/normal/encoding";
import { targetNormalInvertY } from "./core/normal/transform";
import type { PickerOptions } from "./core/palette/eyedropper";
import { ColorLoupe } from "./components/ColorLoupe";
import { canvasArea, fitCanvasZoom, LEFT, SCALES, TOP } from "./components/canvasGeometry";
import { CanvasRulers } from "./components/CanvasRulers";
import type { PixelEdit } from "./core/drawing/pixels";
import { createShadingStroke } from "./core/drawing/shading";
import { drawShape } from "./core/drawing/shapes";
import type { ShapeKind } from "./core/drawing/shapes";
import { radialSegments, resolveAxis } from "./core/drawing/symmetry";
import type { SymmetryOptions } from "./core/drawing/symmetry";
import { createOutlinePath } from "./core/selection/marchingAnts";
import { lassoSelection, lassoVertex } from "./core/selection/lasso";
import { combineSelections, isSelected, polygonSelection } from "./core/selection/mask";
import type { SelectionMode } from "./core/selection/mask";
import { selectionTint, wandSelection } from "./core/selection/wand";
import { tryRotateFloating, tryScaleFloating, trySkewFloating, translateFloating } from "./core/selection/transform";
import { AppError, type Result } from "./core/errors";
import type { FloatingSelection } from "./core/selection/transform";
import { getTileGridLines, getTileWrapCopies } from "./core/tiles/wrap";
import { tileEditBounds, tileStrokePoints, tryPaintTilePixel } from "./core/tiles/paintStroke";
import { tryAutoTileGuidePaths, resolveAutoTileLayout } from "./core/tiles/autotile";
import { floodFillTiles, tryGetTilemapContext, paintTileStamp, pickTileAt, tryUpdateTilemapCel } from "./core/tiles/tilemap";
import { tryPaintTerrainBrush } from "./core/tiles/terrainBrush";
import { canTransformReference, isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "./core/layers";
import type { PbrFrame } from "./core/pbr/materialOps";
import { canPreviewLighting } from "./core/pbr/lightingView";
import { directionalHandle, directionFromHandle, type PbrScene } from "./core/pbr/multiLight";
import type { PbrPreview } from "./core/pbr/pbrPreview";
import { toUserMessage as lightingMessage } from "./core/errorMessages";
import { recordDiagnostic } from "./core/diagnostics";
import { formatColor, packRgba, parseColor, tryParseColor, unpackRgba } from "./core/palette/color";
import type { OnionView } from "./core/timeline/onion";
import { TILE_INDEX_MASK } from "./core/types";
import type { Color, FrameId, LayerId, MaterialChannel, PixelDocument, Pixels, Point, Rect, SelectionMask } from "./core/types";
import type { Viewport } from "./core/workspace";
import type { ControlBarPosition, ThemeChecker } from "./core/settings";
import { marquee, moveOutline, resizeBounds, selectionDelta, selectionMode } from "./core/selection/workflow";
import type { SelectionOptions } from "./core/selection/workflow";
import { isSelectionTool } from "./shortcuts";
import type { CanvasGuide, GuidesState } from "./core/guides";
import { canvasGuides } from "./core/guides";
import type { Tool } from "./shortcuts";
import { createLayerMovePreview, moveDelta, moveGeometry, tryMovePixels } from "./core/layers/move";
import type { MoveGeometry, MoveOptions } from "./core/layers/move";

export { SCALES };
const LazyMetadataOverlay = lazy(() => import("./components/MetadataOverlay").then(({ MetadataOverlay }) => ({ default: MetadataOverlay })));
const ORIGIN = { x: 0, y: 0 };
const EMISSION_BACKDROP_STYLE: CSSProperties = { filter: "brightness(.32)" };
const MOUSE_BUTTON_MASKS = [1, 4, 2] as const; // DOM button order: primary, auxiliary, secondary.
const TRANSPARENT = [0, 0, 0, 0] as const;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const strokeSeed = (p: Point, frame: number) => (p.x * 16381 + p.y * 733 + frame) >>> 0;
const stampRandomness = (enabled: boolean) => ({ randomFlipX: enabled, randomFlipY: enabled, randomRotate: enabled });
const isShape = (tool: Tool): tool is ShapeKind => tool === "line" || tool === "rect" || tool === "ellipse";
const canChainStroke = (tool: Tool) => tool === "pencil" || tool === "brush" || tool === "eraser";
const inRect = (p: Point, box: Rect) => p.x >= box.x && p.y >= box.y && p.x < box.x + box.w && p.y < box.y + box.h;

export type PaintTarget = {
  frameId: FrameId; layerId: LayerId | null; celId?: string; pixels: Pixels; alphaLock: boolean; channel?: MaterialChannel;
};
export type StrokeDraft = { target: PaintTarget; pixels: Pixels; previous?: Pixels; dirty?: Rect };
export type FloatingEdit = { target: PaintTarget; image: FloatingSelection; cut: SelectionMask; aspect?: number };
export type PointerAction = "fg" | "bg" | "size" | "pan";
export type ViewActions = {
  hasPendingEdit?: () => boolean;
  pendingSelection?: () => "incomplete" | "ready" | null;
  pendingInput?: () => object | null;
  nudgePointer?: (x: number, y: number) => boolean;
  fit: () => void; scale: (ratio: number) => void; step: (direction: number) => void;
  focus: () => void; settle: (scope?: "pointer" | "tool") => void; cancel: (reason?: "history" | "pointer") => boolean; confirm?: () => boolean;
};

type Props = {
  agentJob?: AgentDrawing;
  markedBrush?: string;
  materialCursor?: Point;
  onBeginEdit: () => void;
  referenceImages?: CompositeFrameOptions["referenceImages"];
  doc: PixelDocument; frame: number; layer: number; target: PaintTarget | null;
  editChannel: EditChannel; editing3D: boolean;
  viewport: Viewport; onViewport: (view: Viewport) => void; onZoom: (zoom: number) => void;
  pixels: Pixels | null; patch?: ArtworkPatch; sample: Pixels; variantId: string | null;
  /** Visible layers for Fill and Wand when the lighting reference uses a different composite. */
  regionSample?: Pixels;
  material: Pixels | null; materialColor: Color | null; lit: Pixels | null; pbr: PbrLightingView | null; lighting: boolean;
  /** Display-only. Eyedropper and edits continue to read the target's own bytes. */
  normalDisplay?: Pixels;
  normalBrush?: NormalBrushMode;
  /** Surface data layers share the raster target with base color. */
  allowSoftBrush?: boolean;
  onPbr: (view: PbrLightingView) => void; valueCheck: boolean;
  tool: Tool; fg: string; bg: string; brush: BrushSettings; eraserBrush: BrushSettings; grid: boolean; checker: ThemeChecker; space: boolean;
  symmetry: SymmetryOptions; onSymmetry: (next: SymmetryOptions) => void;
  tile: TileLightView;
  frameCache?: import("./core/frameCache").FrameCache | null;
  onion: OnionView | null; playing: boolean; selection: SelectionMask; floating: FloatingEdit | null;
  overlay: Pick<MetadataOverlayProps, "visible" | "mode" | "name" | "hold" | "hiddenIds" | "selectedId"
    | "onMetadataChange" | "onSelectAnnotation" | "projectPath" | "motionPath" | "playheadMs">;
  stamp: CapturedCustomBrush | null;
  onTiles: (view: TilemapPaletteView) => void;
  move: MoveOptions;
  onPickLayer?: (point: Point) => void;
  onBeginMove: (point: Point, menu: Point | null, toggle: boolean) => LayerId[] | undefined;
  onMove: (ids: LayerId[], delta: Point) => void; onMoveError: (error: unknown) => void;
  onDocumentDraft: (doc: PixelDocument | null) => void; onTilePaint: (base: PixelDocument, draft: PixelDocument) => void;
  onText: (point: Point) => void; onError: (error: unknown) => void;
  onBrushSize: (size: number, tool: Tool) => void;
  onTolerance: (value: number, source: "fill" | "wand") => void;
  onPause: () => void; onHover: (p: Point | null, sample?: string) => void; onColor: (color: string, secondary: boolean) => void;
  onPointerActionChange: (action: PointerAction | null) => void;
  onSelect: (selection: SelectionMask) => void; onDraft: (draft: StrokeDraft | null) => void;
  onStampBox?: (box: Rect | null) => void;
  onPaint: (target: PaintTarget, pixels: Pixels, dirty?: Rect, color?: string) => void;
  selectionOptions: SelectionOptions;
  onBeginFloat: (copy: boolean) => FloatingEdit | null; onFloat: (edit: FloatingEdit | null) => void; onDropFloat: () => void;
  onReferencePreview: (draft: (Point & { id: LayerId }) | null) => void;
  onReferenceMove: (layerId: LayerId, x: number, y: number) => void;
  guides?: GuidesState;
  onGuides?: (next: GuidesState) => void;
  context: ToolContext; picker: PickerOptions;
  controlBarDock?: ControlBarPosition;
  fitShortcut?: string; deselectShortcut?: string;
  frameDiff?: Pixels | null;
};

type PaintGesture = {
  kind: "paint"; target: PaintTarget; tool: Tool; origin: Point; last: Point; output: Pixels; color: Color; secondary: boolean;
  brush: BrushSettings; input?: StrokeInput; background: Color; shadeRamp?: string[];
  options: BrushOptions;
  dirty?: Rect; shapeDirty?: Rect; random: () => number; pressure?: number;
  stamp?: BufferedCustomBrushStroke;
  shading?: ReturnType<typeof createShadingStroke>;
  pendingShape?: { point: Point; shift: boolean };
  lastDab?: StampDab;
  pencil?: ReturnType<typeof createPencilStroke>;
  normalTipContact?: (point: Point) => void;
};
type CurveEdit = { stroke: PaintGesture; points: Point[] };
type TileGesture = {
  kind: "tile"; base: PixelDocument; doc: PixelDocument; layerId: LayerId; frame: number; last: Point;
  onlyCell?: Rect;
  color: Color; erase: boolean; fill: boolean; tiles: TilemapPaletteView; selection: SelectionMask; hitSelection?: boolean;
};
type LayerDrag = { kind: "layers"; origin: Point; ids: LayerId[]; geometry: MoveGeometry;
  delta: ReturnType<typeof moveDelta>; tick: number;
  preview?: { doc: PixelDocument; target: PaintTarget; render: NonNullable<ReturnType<typeof createLayerMovePreview>> } | null };
type RegionGesture = {
  kind: "region"; originX: number; seed: Point; initial: number; tolerance: number; applied?: number; tick: number;
  options: FloodFillOptions;
} & (
  | { tool: "fill"; target: PaintTarget; color: Color; result?: ReturnType<typeof floodFill> }
  | { tool: "wand"; pixels: Pixels; previous: SelectionMask; mode: SelectionMode; result?: SelectionMask }
);
type RegionPreview = { tolerance: number; count: number; selection?: SelectionMask; tint?: Pixels | null };
type Gesture = LayerDrag | RegionGesture | { kind: "pan"; origin: Point; pan: Point; zoom: number }
  | { kind: "stampBox"; origin: Point; bounds: Rect }
  | { kind: "sample"; secondary: boolean; confirmed?: Point }
  | { kind: "size"; origin: number; initial: number; size: number; tool: Tool; moved: boolean; sample: string; secondary: boolean }
  | { kind: "selection"; origin: Point; points: Point[]; previous: SelectionMask; mode: SelectionMode; lasso: boolean; last?: Point }
  | { kind: "outline"; origin: Point; previous: NonNullable<SelectionMask> }
  | { kind: "float"; origin: Point; start: FloatingEdit; handle: string; fresh?: boolean }
  | { kind: "axis"; axis: "axisX" | "axisY" | "center"; start: SymmetryOptions; origin: Point }
  | { kind: "guide"; guide: CanvasGuide; start: GuidesState; grab?: number }
  | { kind: "light"; index: number; start: PbrLightingView; origin: Point }
  | { kind: "curve"; index: number; start: Point; origin: Point }
  | TileGesture
  | { kind: "reference"; layerId: LayerId; start: Point; origin: Point; current: Point }
  | PaintGesture;
function editsDocument(gesture: Gesture) {
  return gesture.kind === "paint" || gesture.kind === "tile" || gesture.kind === "layers"
    || gesture.kind === "reference" || gesture.kind === "curve" || gesture.kind === "float"
    || (gesture.kind === "region" && gesture.tool === "fill");
}

type ActiveGesture = {
  pointerId: number; mouseButton?: number; gesture: Gesture;
  pointerDelta?: ReturnType<typeof moveDelta>; nudge?: Point;
  plane: { x: number; y: number; boardX: number; boardY: number; zoom: number };
  pendingZoom?: number | null; pendingSize?: Rect;
};
type ClientPoint = Pick<PointerEvent, "clientX" | "clientY">;

function locksInputPlane({ kind }: Gesture) {
  // pointer() uses the captured transform for every gesture. Only panning
  // intentionally moves the artwork under that pointer.
  return kind !== "pan";
}

export function usePbrPixels(
  frame: PbrFrame | null, width: number, height: number, scene: PbrScene | undefined,
  tabId: string, frameId: string | undefined, variant: string | null, adjusting: boolean,
  prepared?: Pixels,
) {
  const enabled = !!scene && canPreviewLighting(width, height);
  const [renderer, setRenderer] = useState<{ preview?: PbrPreview; width: number; height: number } | null>(null);
  const [result, setResult] = useState<{ key: symbol; source: symbol; pixels: Pixels | null; error?: string } | null>(null);
  // Linked frames can share an exact render. Only retain an earlier light
  // position while tuning the same frame with the same immutable inputs.
  const input = useMemo(() => enabled && renderer?.preview && renderer.width === width && renderer.height === height && frame
    ? { preview: renderer.preview, frame } : null,
  [enabled, renderer, width, height, tabId, variant, scene?.invertY, frame?.diffuse, frame?.normal, frame?.emission, frame?.specular]);
  const source = useMemo(() => Symbol(), [input, frameId]);
  const request = useMemo(() => input && scene ? { key: Symbol(), input, scene } : null, [input, scene]);
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let preview: PbrPreview | undefined;
    void import("./core/pbr/pbrPreview").then(({ createPbrPreview }) => {
      if (disposed) return;
      preview = createPbrPreview(width, height);
      setRenderer({ preview, width, height });
    }).catch(cause => {
      if (!disposed) {
        recordDiagnostic("lighting.preview.load", cause);
        setRenderer({ width, height });
      }
    });
    return () => {
      disposed = true;
      preview?.dispose();
      setRenderer(null);
      setResult(null);
    };
  }, [enabled, width, height]);
  const latest = useRef<{ request: NonNullable<typeof request>; source: symbol } | null>(null);
  const tick = useRef<number | null>(null);
  useLayoutEffect(() => {
    // A linked frame can adopt an exact result, including one still in flight.
    latest.current = request && !prepared ? { request, source } : null;
    if (request && prepared) {
      // Promote the prefetched frame so pausing doesn't drop back to diffuse.
      if (result?.key !== request.key || result.source !== source || result.pixels !== prepared) {
        setResult({ key: request.key, source, pixels: prepared });
      }
    } else if (result && (!request || (!adjusting && result.source === source && result.key !== request.key))) {
      // Selecting a new preset also clears the fallback for a subsequent drag.
      setResult(null);
    } else if (request && result?.key === request.key && result.source !== source) {
      setResult({ ...result, source });
    }
  }, [request, source, result, adjusting, prepared]);
  useLayoutEffect(() => {
    if (!request || prepared || tick.current !== null || result?.key === request.key) return;
    // Coalesce pointer moves without repeatedly cancelling a scheduled frame.
    tick.current = requestAnimationFrame(() => {
      tick.current = null;
      const job = latest.current?.request;
      if (!job) return;
      void job.input.preview.tryRender(job.input.frame, job.scene).then(rendered => {
        if (latest.current?.request !== job) return;
        const current = { key: job.key, source: latest.current.source };
        if (rendered.ok) setResult({ ...current, pixels: rendered.value });
        else setResult({ ...current, pixels: null,
          error: rendered.error.kind === "cancelled" ? undefined : lightingMessage(rendered.error) });
      }, cause => {
        if (latest.current?.request === job) setResult({ key: job.key, source: latest.current.source, pixels: null,
          error: lightingMessage(cause) });
      });
    });
  }, [request, prepared, result?.key]);
  useLayoutEffect(() => () => {
    latest.current = null;
    if (tick.current !== null) cancelAnimationFrame(tick.current);
    tick.current = null;
  }, []);
  const exact = !!request && result?.key === request.key;
  const unavailable = enabled && renderer && !renderer.preview && renderer.width === width && renderer.height === height;
  return {
    preview: input?.preview,
    pending: enabled && !!frame && !prepared && !exact && !unavailable,
    exactPixels: prepared ?? (exact ? result?.pixels : null),
    lit: prepared ?? (request && result && (exact || (adjusting && result.source === source)) ? result.pixels : null),
    error: unavailable ? label("光照预览加载失败，请重新开启。", "Failed to load lighting. Toggle the preview to retry.")
      : exact ? result?.error : undefined,
  };
}

function unionBounds(a: Rect | undefined, b: Rect | null | undefined): Rect | undefined {
  if (!a || !b) return a ?? b ?? undefined;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function outsideArtwork(bounds: Rect, width: number, height: number, zoom: number): CSSProperties | undefined {
  const clip = intersectRects(bounds, { x: 0, y: 0, w: width, h: height });
  if (clip.w === bounds.w && clip.h === bounds.h) return;
  const style: CSSProperties = { left: bounds.x * zoom, top: bounds.y * zoom, width: bounds.w * zoom, height: bounds.h * zoom };
  if (clip.w && clip.h) {
    const left = (clip.x - bounds.x) * zoom, top = (clip.y - bounds.y) * zoom;
    const right = left + clip.w * zoom, bottom = top + clip.h * zoom;
    const corners = [[left, top], [right, top], [right, bottom], [left, bottom], [left, top]];
    style.clipPath = "polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, "
      + corners.map(([x, y]) => x + "px " + y + "px").join(", ") + ")";
  }
  return style;
}

function brushPath(width: number, height: number, point: Point, brush: BrushOptions, zoom: number, lockedPixels?: Pixels) {
  // Leave one empty column so neighboring rows never share a horizontal edge.
  const stride = width + 1;
  const cells = new Set<number>();
  visitBrushPixels(width, height, [point], brush, (index, x, y) => {
    if (!lockedPixels || lockedPixels[index * 4 + 3]) cells.add(y * stride + x);
  });
  const outline: string[] = [];
  for (const cell of cells) {
    const x = cell % stride, y = Math.floor(cell / stride);
    if (!cells.has(cell - stride)) outline.push("M" + x * zoom + " " + y * zoom + "h" + zoom);
    if (!cells.has(cell + stride)) outline.push("M" + x * zoom + " " + (y + 1) * zoom + "h" + zoom);
    if (!cells.has(cell - 1)) outline.push("M" + x * zoom + " " + y * zoom + "v" + zoom);
    if (!cells.has(cell + 1)) outline.push("M" + (x + 1) * zoom + " " + y * zoom + "v" + zoom);
  }
  return outline.join("");
}

export const Drawing = forwardRef<ViewActions, Props>(function Drawing(props, handle) {
  const { doc, viewport, tool, brush, fg, bg, selection, floating, tile, symmetry, playing, space } = props;
  const { width, height, tileConfig } = doc;
  const pane = useRef<HTMLDivElement>(null);
  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapCanvases = useRef(new Set<HTMLCanvasElement>());
  const [keyboardFocus, setKeyboardFocus] = useViewportFocus(pane);
  const [readout, setReadout] = useState<Element | null>(null);
  const active = useRef<ActiveGesture | null>(null);
  const pendingDraft = useRef<StrokeDraft | null>(null);
  const lastPreview = useRef<Pixels | undefined>(undefined);
  const curve = useRef<CurveEdit | null>(null);
  const [regionPreview, setRegionPreview] = useState<RegionPreview | null>(null);
  const [selectionMiss, setSelectionMiss] = useState(false);
  const missTimer = useRef(0);
  useEffect(() => {
    setSelectionMiss(false);
    return () => window.clearTimeout(missTimer.current);
  }, [doc, selection, tool, playing]);
  function reportSelectionMiss() {
    if (!selection?.bounds.w) return;
    window.clearTimeout(missTimer.current);
    setSelectionMiss(true);
    missTimer.current = window.setTimeout(() => setSelectionMiss(false), 1800);
  }
  const [selectionDrag, setSelectionDrag] = useState<ReturnType<typeof selectionDelta> | null>(null);
  const [layerDrag, setLayerDrag] = useState<Pick<LayerDrag, "delta" | "geometry"> | null>(null);
  useEffect(() => () => {
    const current = active.current?.gesture;
    if (current?.kind === "layers" || current?.kind === "region") cancelAnimationFrame(current.tick);
  }, []);
  const [curvePoints, setCurvePoints] = useState<Point[]>([]);
  const draftFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(draftFrame.current), []);
  const [size, setSize] = useState<Rect>({ x: 0, y: 0, w: 620, h: 380 });
  const [hover, setHover] = useState<(Point & { raw?: Point }) | null>(null);
  const [tipSize, setTipSize] = useState<number | null>(null);
  const [altHeld, setAltHeld] = useState(false);
  const [pointerAction, setPointerAction] = useState<PointerAction | null>(null);
  const dragging = pointerAction === "pan";
  const { onPointerActionChange } = props;
  useLayoutEffect(() => {
    if (!pointerAction) return;
    onPointerActionChange(pointerAction);
    return () => onPointerActionChange(null);
  }, [pointerAction, onPointerActionChange]);
  const pointerAt = useRef(ORIGIN);
  const lastClient = useRef<ClientPoint | null>(null);
  useEffect(() => {
    const update = (e: KeyboardEvent) => { if (e.key === "Alt") setAltHeld(e.type === "keydown"); };
    const clear = () => {
      setAltHeld(false);
      // A window can lose focus without pointercancel or lostpointercapture.
      if (active.current?.gesture.kind === "stampBox") endGesture(true);
    };
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", clear);
    };
  }, []);
  const [handleDrag, setHandleDrag] = useState<"light" | "curve" | "axisX" | "axisY" | "center" | "float" | "guideX" | "guideY" | null>(null);
  const [activeGuideId, setActiveGuideId] = useState<string | null>(null);
  const lastStrokeEnd = useRef<Point | null>(null);
  // Deletion can reuse the same index. A new cel or a display-only preview keeps the same edit target.
  const strokeFrameId = doc.frames[props.frame]?.id, strokeLayerId = doc.layers[props.layer]?.id;
  useLayoutEffect(() => { lastStrokeEnd.current = null; },
    [strokeFrameId, strokeLayerId, props.editChannel, props.editing3D, width, height]);
  const [polyline, setPolyline] = useState<Point[]>([]);
  const [stampBox, setStampBox] = useState<Rect | null>(null);
  const polygon = useRef<{ points: Point[]; previous: SelectionMask; mode: SelectionMode } | null>(null);
  const area = canvasArea(size.w, size.h, props.controlBarDock);
  const { w: availW, h: availH } = area;
  // The dock can change before ResizeObserver delivers the new split size.
  // Keep the artwork aligned with the captured input plane through pointerup.
  const heldPlane = active.current && locksInputPlane(active.current.gesture) ? active.current.plane : undefined;
  const zoom = heldPlane?.zoom ?? viewport.zoom ?? fitCanvasZoom(area, width, height, viewport.pan, !props.controlBarDock);
  const boardW = width * zoom, boardH = height * zoom;
  const originX = area.x + (availW - boardW) / 2;
  const originY = area.y + (availH - boardH) / 2;
  const shiftX = heldPlane ? heldPlane.x - size.x : 0, shiftY = heldPlane ? heldPlane.y - size.y : 0;
  const boardX = heldPlane ? heldPlane.boardX + shiftX : Math.round(originX + viewport.pan.x);
  const boardY = heldPlane ? heldPlane.boardY + shiftY : Math.round(originY + viewport.pan.y);
  const outOfView = viewport.zoom != null && !dragging && (boardX + boardW <= area.x
    || boardY + boardH <= area.y || boardX >= area.x + availW || boardY >= area.y + availH);
  const materialEditing = Boolean(props.target?.channel);
  const materialBlocked = Boolean(props.pbr && props.pbr.channel !== "diffuse" && props.pbr.channel !== props.target?.channel);
  const lighting = props.lighting;
  const job = props.agentJob;
  const ink = useAgentFrame(job, doc, props.frame, props.variantId, props.referenceImages);
  const agentTip = ink?.cursor;
  const strokePixels = ink?.pixels;
  // The lighting worker excludes references. Use its diffuse input while
  // waiting and when picking the unlit color under the preview.
  const unlit = lighting ? props.sample : props.pixels;
  const pixels = lighting ? props.lit ?? unlit : strokePixels ?? props.normalDisplay ?? (materialEditing ? props.material : unlit);
  const patch = lighting || materialEditing || strokePixels || props.normalDisplay ? undefined : props.patch;
  const brushCheck = useMemo(() => validateBrushSettings(tool, brush), [tool, brush]);
  const brushMask = useMemo(() => brushCheck.ok ? createBrushMask(brush.width, brush.shape) : undefined,
    [brushCheck.ok, brush.width, brush.shape]);
  const normalInvertY = targetNormalInvertY(doc, props.target);
  const paintOptions: BrushOptions = { brush: brushMask, selection, symmetry, normalInvertY,
    wrapX: tileConfig.wrapX, wrapY: tileConfig.wrapY, alphaLock: props.target?.alphaLock };
  // Tracing is local to the mask. Dragging its origin only shifts the SVG group.
  const plane = floating ? null : selection;
  const outline = useMemo(() => plane ? createOutlinePath(plane) : null, [plane?.mask, plane?.bounds.w, plane?.bounds.h]);
  const outlinePath = useMemo(() => outline?.(zoom) ?? "", [outline, zoom]);
  // Fragmented selections can otherwise generate a multi-megabyte SVG path.
  const complexTint = useMemo(() => !outlinePath && plane?.mask.length ? selectionTint(plane).pixels : null,
    [outlinePath, plane?.mask]);
  const wandPreview = regionPreview?.selection !== undefined;
  const tinted = wandPreview ? regionPreview.selection : plane;
  const tint = wandPreview ? regionPreview.tint : complexTint;
  const tiles = useMemo(() => getTileWrapCopies(width, height, tileConfig, tile.wrapOpacity),
    [width, height, tileConfig, tile.wrapOpacity]);
  const grid = useMemo(() => getTileGridLines(width, height, tileConfig, tile.gridPlacement),
    [width, height, tileConfig, tile.gridPlacement]);
  const iso = useMemo(() => tileConfig.showGrid && tileConfig.gridKind === "isometric"
    ? isoGridLines({ x: 0, y: 0, w: width, h: height }, {
      tileWidth: isoGuideSize(tileConfig.gridW).width,
      origin: { x: tile.gridPlacement.offsetX, y: tile.gridPlacement.offsetY },
    }) : null, [width, height, tileConfig, tile.gridPlacement]);
  const guide = useMemo(() => {
    if (!tile.showGuide || tileConfig.autoTileMode === "none") return null;
    const layout = resolveAutoTileLayout(tileConfig.autoTileMode, width, height, tileConfig.gridW, tileConfig.gridH);
    return layout ? tryAutoTileGuidePaths(layout, tileConfig.gridW, tileConfig.gridH) : null;
  }, [width, height, tileConfig.autoTileMode, tileConfig.gridW, tileConfig.gridH, tile.showGuide]);
  useEffect(() => {
    if (guide && !guide.ok) props.onError(guide.error);
  }, [guide]);
  const lastTileRequest = useRef(tile.locateTile);
  const [locatedTile, setLocatedTile] = useState<Rect>();
  useLayoutEffect(() => {
    const rect = tile.locateTile;
    if (!rect || rect === lastTileRequest.current) return;
    lastTileRequest.current = rect;
    const limit = Math.min(availW / rect.w, availH / rect.h) * 0.56;
    const scale = SCALES.filter(value => value <= limit).at(-1) ?? SCALES[0];
    props.onViewport({ zoom: scale, pan: {
      x: ((width - rect.w) / 2 - rect.x) * scale,
      y: ((height - rect.h) / 2 - rect.y) * scale,
    } });
    setLocatedTile(rect);
    const timer = window.setTimeout(() => setLocatedTile(undefined), 1600);
    return () => window.clearTimeout(timer);
  }, [tile.locateTile]);
  const onion = useMemo(() => props.onion && !playing && !materialEditing && !lighting
    ? onionArt(doc, props.frame, props.onion, { variantId: props.variantId }, props.frameCache) : [],
  [doc, props.frame, props.onion, props.variantId, props.frameCache, playing, materialEditing, lighting]);

  useLayoutEffect(() => {
    const element = pane.current!;
    // Drawing and the cursor readout share the tab lifetime. Portal only the
    // transient numbers so pointer updates never invalidate the editor shell.
    setReadout(element.closest(".shell")?.querySelector(".status-readout") ?? null);
    const measure = () => {
      const { x, y } = element.getBoundingClientRect();
      const w = element.clientWidth, h = element.clientHeight;
      // Keep the loupe and rulers inside the live pane. The input plane
      // locks the artwork until release, when even a no-op stroke must refit.
      if (active.current && locksInputPlane(active.current.gesture)) {
        active.current.pendingSize = { x, y, w, h };
      }
      setSize(size => size.w === w && size.h === h && size.x === x && size.y === y ? size : { x, y, w, h });
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    // The responsive tool rail can shift the pane without changing its size.
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, [props.controlBarDock]);

  useEffect(() => {
    if (tool !== "lasso" || !brush.polygon) {
      polygon.current = null;
      setPolyline([]);
    }
  }, [tool, brush.polygon, props.frame, props.layer, width, height]);

  useLayoutEffect(() => { props.onZoom(zoom); }, [zoom, props.onZoom]);

  function setZoom(ratio: number | null, anchor = { x: area.x + availW / 2, y: area.y + availH / 2 }) {
    // Keep all samples, including pointerup, in the same coordinate system.
    if (active.current) {
      active.current.pendingZoom = ratio;
      return;
    }
    if (ratio === null) {
      props.onViewport({ zoom: null, pan: ORIGIN });
      return;
    }
    const baseX = area.x + (availW - width * ratio) / 2;
    const baseY = area.y + (availH - height * ratio) / 2;
    props.onViewport({ zoom: ratio, pan: { x: anchor.x - (anchor.x - boardX) / zoom * ratio - baseX,
      y: anchor.y - (anchor.y - boardY) / zoom * ratio - baseY } });
  }

  function step(direction: number, anchor?: Point) {
    const next = direction > 0 ? SCALES.find((ratio) => ratio > zoom) : SCALES.filter((ratio) => ratio < zoom).at(-1);
    if (next !== undefined) setZoom(next, anchor);
  }

  function closePolygon(cancel = false) {
    const state = polygon.current;
    if (!state) return false;
    if (!cancel && state.points.length >= 3) {
      props.onSelect(combineSelections(state.previous, polygonSelection(state.points, width, height), state.mode));
    }
    polygon.current = null;
    setPolyline([]);
    return true;
  }

  function pendingSelection(): "incomplete" | "ready" | null {
    // Settling a wand preview cancels it. A two-point lasso has no mask yet.
    if (polygon.current) return polygon.current.points.length < 3 ? "incomplete" : "ready";
    const gesture = active.current?.gesture;
    if (gesture?.kind === "region" && gesture.tool === "wand") return "incomplete";
    if (gesture?.kind === "selection") return gesture.lasso && gesture.points.length < 3 ? "incomplete" : "ready";
    return gesture?.kind === "outline" ? "ready" : null;
  }

  function fit() { setZoom(null); }
  useImperativeHandle(handle, () => ({
    fit, scale: setZoom, step, pendingSelection, nudgePointer,
    // A delayed paste may settle only the gesture, curve or polygon it was invoked on.
    pendingInput: () => active.current ? lastClient.current ?? active.current
      : curve.current?.points ?? polygon.current?.points.at(-1) ?? null,
    hasPendingEdit: () => !!curve.current || !!(active.current && editsDocument(active.current.gesture)),
    focus: () => pane.current?.focus({ preventScroll: true }),
    settle: (scope) => {
      const gesture = active.current?.gesture;
      // Releasing a held tool must not end an independent pointer gesture or expose the draft to Esc.
      if (scope !== "tool" || (gesture?.kind !== "sample" && gesture?.kind !== "size" && gesture?.kind !== "pan")) {
        endGesture(gesture?.kind === "region" || (gesture?.kind === "size" && (scope === "pointer" || !gesture.moved)));
      }
      // A focus handoff ends capture without accepting a pending polygon or curve.
      if (scope !== "pointer") { closePolygon(); finishCurve(); }
    },
    cancel: (reason) => {
      const kind = active.current?.gesture.kind;
      if (!reason && props.onStampBox) {
        endGesture(true);
        props.onStampBox(null);
        return true;
      }
      if (reason === "pointer" && !kind) return false;
      if (kind) {
        endGesture(true);
        // A stroke may still be waiting for its first animation frame.
        if (reason !== "history" || (kind !== "pan" && kind !== "sample" && kind !== "size")) return true;
      }
      return closePolygon(true) || finishCurve(true);
    },
    confirm: () => closePolygon() || finishCurve(),
  }));

  const wheelHandlers = useRef({ step, rememberPointer });
  wheelHandlers.current = { step, rememberPointer };
  useEffect(() => {
    const element = pane.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (!event.deltaY || active.current) return;
      if (!lastClient.current) wheelHandlers.current.rememberPointer(event);
      const rect = element.getBoundingClientRect();
      wheelHandlers.current.step(event.deltaY < 0 ? 1 : -1, { x: event.clientX - rect.x, y: event.clientY - rect.y });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  function inputPlane() {
    const { x, y } = pane.current!.getBoundingClientRect();
    return { x, y, boardX, boardY, zoom };
  }

  function rememberPointer({ clientX, clientY }: ClientPoint) {
    lastClient.current = { clientX, clientY };
  }

  function pointer(event: ClientPoint & { pointerId?: number }) {
    // Split panes can move the DOM origin and change the dock mid-gesture.
    // Use the same client-to-canvas transform through the final pointerup.
    const entry = active.current?.pointerId === event.pointerId ? active.current : null;
    const plane = entry?.plane ?? inputPlane();
    const at = { x: event.clientX - plane.x, y: event.clientY - plane.y };
    const sourceAt = (e: ClientPoint) => ({
      x: (e.clientX - plane.x - plane.boardX) / plane.zoom, y: (e.clientY - plane.y - plane.boardY) / plane.zoom,
    });
    const source = sourceAt(event);
    const point = { x: Math.floor(source.x), y: Math.floor(source.y) };
    const config = entry?.gesture.kind === "tile" ? entry.gesture.base.tileConfig : tileConfig;
    const x = resolveAxis(point.x, width, config.wrapX), y = resolveAxis(point.y, height, config.wrapY);
    const inWork = at.x >= LEFT && at.y >= TOP;
    const inside = inWork && x === point.x && y === point.y && x >= 0 && y >= 0;
    const unwrapped = (value: number, extent: number, wrap: boolean) => value >= (wrap ? -extent : 0)
      && value < extent * (wrap ? 2 : 1);
    const inTile = inWork && unwrapped(point.x, width, config.wrapX) && unwrapped(point.y, height, config.wrapY);
    return { at, source, sourceAt, point, inside, inTile, projected: inTile ? { x, y } : null };
  }

  function capture(event: PointerEvent<HTMLDivElement>, gesture: Gesture) {
    // Decide after resolving right-click, modifier and tool bindings. Reading
    // colors or navigating must not discard a live draft.
    if (editsDocument(gesture)) props.onBeginEdit();
    active.current = { pointerId: event.pointerId, gesture, plane: inputPlane(),
      mouseButton: event.pointerType === "mouse" ? event.button : undefined };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function shapeEndpoint(origin: Point, end: Point, shift: boolean) {
    if (!shift || tool === "line") return end;
    const dx = end.x - origin.x, dy = end.y - origin.y;
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: origin.x + size * (dx < 0 ? -1 : 1), y: origin.y + size * (dy < 0 ? -1 : 1) };
  }

  function stagePaint(gesture: PaintGesture, result: PixelEdit, replacing = false) {
    if (result.pixels === gesture.output) return;
    const dirty = replacing ? unionBounds(gesture.shapeDirty, result.dirty) : result.dirty ?? undefined;
    if (replacing) gesture.shapeDirty = result.dirty ?? undefined;
    // Preview invalidation includes the old shape. Only the final shape is ink.
    gesture.dirty = replacing ? gesture.shapeDirty : unionBounds(gesture.dirty, dirty);
    gesture.output = result.pixels;
    pendingDraft.current = { target: gesture.target, pixels: result.pixels,
      previous: lastPreview.current ?? gesture.target.pixels, dirty: unionBounds(pendingDraft.current?.dirty, dirty) };
  }

  function flushPaint(gesture: PaintGesture) {
    if (gesture.pendingShape) {
      const { point, shift } = gesture.pendingShape;
      gesture.pendingShape = undefined;
      const { color, background, tool: strokeTool, brush, options } = gesture;
      if (options.selectionContact && (isShape(strokeTool) || strokeTool === "bezier")) options.selectionContact.hit = false;
      if (isShape(strokeTool)) {
        const isoSnap = strokeTool === "line" && (Boolean(brush.isoLock) || (shift && tileConfig.gridKind === "isometric"));
        const end = isoSnap
          ? (brush.isoLock && !shift ? snapIsoOrAxisEndpoint(gesture.origin, point) : snapIsoLineEndpoint(gesture.origin, point))
          : shapeEndpoint(gesture.origin, point, shift);
        const mode = brush.shapeMode === "strokeAndFill" ? { mode: "strokeAndFill", background } as const : { mode: brush.shapeMode };
        stagePaint(gesture, drawShape(gesture.target.pixels, width, height, strokeTool, gesture.origin, end,
          { ...options, ...mode, foreground: color, snap: shift && !isoSnap }), true);
      } else if (strokeTool === "bezier") {
        const controls = curveControls(gesture.origin, point, brush.curveDegree);
        setCurvePoints(controls);
        stagePaint(gesture, renderCurve(gesture, controls), true);
      } else if (strokeTool === "gradient") {
        stagePaint(gesture, applyGradient(gesture.target.pixels, width, height, { ...options, start: gesture.origin, end: point,
          kind: brush.gradientKind, midpoint: brush.gradientMidpoint / 100, dither: brush.gradientDither,
          colors: rampColors(brush, [color, background]) }), true);
      }
      return;
    }
    const result = gesture.pencil?.flush() ?? gesture.shading?.flush() ?? gesture.stamp?.flush();
    if (result) stagePaint(gesture, result);
  }

  function queuePaint(gesture: PaintGesture, result?: PixelEdit, replacing = false) {
    if (result) stagePaint(gesture, result, replacing);
    if (!gesture.pencil && !gesture.shading && !gesture.stamp && !gesture.pendingShape && !pendingDraft.current) return;
    if (!draftFrame.current) draftFrame.current = requestAnimationFrame(() => {
      draftFrame.current = 0;
      flushPaint(gesture);
      if (!pendingDraft.current) return;
      lastPreview.current = pendingDraft.current.pixels;
      props.onDraft(pendingDraft.current);
      pendingDraft.current = null;
    });
  }

  function clearDraft() {
    cancelAnimationFrame(draftFrame.current);
    draftFrame.current = 0;
    pendingDraft.current = null;
    lastPreview.current = undefined;
    props.onDraft(null);
  }

  function curveControls(start: Point, end: Point, degree: 2 | 3) {
    const points = [start];
    for (let i = 1; i < degree; i++) {
      points.push({ x: start.x + (end.x - start.x) * i / degree,
        y: start.y + (end.y - start.y) * i / degree });
    }
    return [...points, end];
  }

  function renderCurve({ target, color, options }: PaintGesture, points: Point[]) {
    // Rotate controls before rasterizing each radial copy. Other curves keep
    // their existing pixel-perfect centerline even with a wider brush.
    if (options.symmetry?.mode === "radial") {
      const [a, b, c, d] = points;
      return drawBezier(target.pixels, width, height, d ? [a, b, c, d] : [a, b, c], color, options);
    }
    return stampBrush(target.pixels, width, height, rasterizeBezier(points), color, options);
  }

  function updateCurve(edit: CurveEdit, points: Point[]) {
    edit.points = points;
    setCurvePoints(points);
    const { stroke } = edit;
    if (stroke.options.selectionContact) stroke.options.selectionContact.hit = false;
    queuePaint(stroke, renderCurve(stroke, points), true);
  }

  function finishCurve(cancel = false): boolean {
    const edit = curve.current;
    if (!edit) return false;
    curve.current = null;
    setCurvePoints([]);
    clearDraft();
    if (!cancel && edit.stroke.shapeDirty) {
      props.onPaint(edit.stroke.target, edit.stroke.output, edit.stroke.shapeDirty, formatColor(packRgba(...edit.stroke.color)));
    } else if (!cancel && edit.stroke.options.selectionContact?.hit === false) reportSelectionMiss();
    return true;
  }

  function rampColors(brush: BrushSettings, fallback: Color[]): Color[] {
    const { colors } = parseBrushRamp(brush.ramp);
    return colors.length > 1 ? colors.map((value) => unpackRgba(parseColor(value))) : fallback;
  }

  function paint(gesture: PaintGesture, point: Point, shift: boolean, samples: StrokeSample[] = [{ point }]) {
    const { color, background, tool: strokeTool, brush, options } = gesture;
    const from = { point: gesture.last, pressure: gesture.pressure };
    if (isShape(strokeTool) || strokeTool === "bezier" || strokeTool === "gradient") {
      // Coalesce full-canvas shape, curve, and gradient previews to one raster pass per display frame.
      gesture.pendingShape = { point, shift };
    } else if (strokeTool === "stamp" && gesture.stamp) {
      gesture.stamp.append([point]);
    } else if (strokeTool === "shade" && brush.shadeMode !== "replace") {
      gesture.shading ??= createShadingStroke(gesture.output, width, height, {
        ...options,
        ...(gesture.shadeRamp ? { mode: "ramp" as const, ramp: gesture.shadeRamp }
          : { mode: "auto" as const, valueStep: brush.shadeStrength / 100, hueStep: brush.shadeStrength }),
        direction: gesture.secondary !== (brush.shadeDirection === "darken") ? "darken" : "lighten",
      });
      const points = Array.from(strokeBatches(from, samples, brush, false)).flatMap((batch) => batch.points);
      gesture.shading.append(points);
    } else if (isFreehand(strokeTool)) {
      // All remaining freehand tools share the single-copy buffered stroke path flushed once per RAF.
      gesture.pencil ??= createPencilStroke(gesture.output, width, height, strokeTool === "shade" ? "replace" : strokeTool, {
        brush, options, color, background, ramp: strokeTool === "spray" ? rampColors(brush, []) : [], random: gesture.random,
      });
      gesture.pencil.append(from, samples);
      if (gesture.normalTipContact) {
        for (const sample of samples) {
          if (options.selectionContact?.hit) break;
          gesture.normalTipContact(sample.point);
        }
      }
    } else return;
    gesture.last = point;
    if (gesture.input) {
      gesture.pressure = samples[samples.length - 1].pressure;
      setTipSize(effectiveSize(brush, strokeTool === "spray" || strokeTool === "jumble", gesture.pressure));
    }
    queuePaint(gesture);
  }

  function paintTiles(gesture: TileGesture, point: Point) {
    const { layerId, frame, base } = gesture;
    function reject(error: unknown) {
      props.onError(error);
      endGesture(true);
    }
    try {
      const resolved = tryGetTilemapContext(gesture.doc, layerId, frame);
      if (!resolved.ok) return reject(resolved.error);
      const grid = resolved.value;
      if (!grid) return;
      const { tileW, tileH } = grid.tileset;
      let next = gesture.doc;
      if (gesture.tiles.mode === "pixel") {
        for (const { x, y } of tileStrokePoints(base, gesture.last, point)) {
          if (!isSelected(gesture.selection, x, y)) continue;
          gesture.hitSelection = true;
          const edited = tryPaintTilePixel(next, base, x, y, gesture.color, layerId, frame, gesture.onlyCell);
          if (!edited.ok) return reject(edited.error);
          next = edited.value;
        }
      } else {
        const empty = { width: 1, height: 1, cells: new Uint32Array(1) };
        const stamp = gesture.erase ? empty : gesture.tiles.tilesetId === grid.tileset.id ? gesture.tiles.stamp : null;
        const updated = tryUpdateTilemapCel(next, (context) => {
          let cells = context.cells;
          for (const { x, y } of tileStrokePoints(base, gesture.last, point, tileW, tileH)) {
            const state = { ...context, cells };
            if (gesture.tiles.mode === "terrain") {
              const painted = tryPaintTerrainBrush(state, grid.tileset, x, y, !gesture.erase);
              if (!painted.ok) return painted;
              cells = painted.value;
            } else if (stamp && gesture.fill) cells = floodFillTiles(state, x, y, stamp.cells[0]);
            else if (stamp) cells = paintTileStamp(state, x, y, stamp);
          }
          return cells;
        }, layerId, frame);
        if (!updated.ok) return reject(updated.error);
        next = updated.value;
      }
      gesture.last = point;
      if (next !== gesture.doc) {
        gesture.doc = next;
        props.onDocumentDraft(next);
      }
    } catch (error) {
      reject(error);
    }
  }

  // The painted 3D normal is a raster. Read its raw bytes even when it is read-only.
  const normalLayer = doc.material3d?.layers.normal;
  const pickNormal = normalInvertY !== undefined ||
    (!materialBlocked && !props.target && !!normalLayer && doc.layers[props.layer]?.id === normalLayer);
  const normalPixels = pickNormal ? props.material ?? props.target?.pixels
    ?? (normalLayer ? doc.celStore.get(doc.frames[props.frame].cels[normalLayer]) : undefined) : undefined;
  const sourceForPicker = useMemo(() => pickNormal ? { kind: "material" as const, pixels: normalPixels } : ink
    ? sampleSource(ink.doc, ink.frame, ink.doc.layers.findIndex(l => l.id === doc.layers[props.layer].id),
      props.picker, ink.pixels, null, props.variantId, props.referenceImages)
    : sampleSource(doc, props.frame, props.layer, props.picker, unlit ?? props.sample, props.material,
      props.variantId, lighting ? undefined : props.referenceImages),
  [pickNormal, normalPixels, ink, doc, props.frame, props.layer, props.picker, unlit, props.sample, props.material, props.variantId, lighting, props.referenceImages]);
  function sampledColor(point: Point, secondary: boolean) {
    // Resolve absent normals before Keep Alpha can turn hidden RGB into opaque ink.
    if (pickNormal && !normalPixels?.[(point.y * width + point.x) * 4 + 3]) return FLAT_NORMAL_COLOR;
    return sampleHex(sourceForPicker, width, point, props.picker.keepAlpha ? secondary ? bg : fg : undefined);
  }

  function startSample(event: PointerEvent<HTMLDivElement>, point: Point, at: Point, secondary: boolean) {
    pointerAt.current = at;
    setHover(point);
    setPointerAction(secondary ? "bg" : "fg");
    capture(event, { kind: "sample", secondary });
  }

  function evaluateRegion(gesture: RegionGesture, show: boolean) {
    const { tolerance, seed } = gesture;
    if (gesture.applied === tolerance) return;
    const options = { ...gesture.options, tolerance };
    if (gesture.tool === "fill") {
      const { target, color, result: previous } = gesture;
      const result = floodFill(target.pixels, width, height, seed, color, options);
      gesture.result = result;
      if (show) {
        props.onDraft(result.dirty ? { target, pixels: result.pixels, previous: previous?.pixels ?? target.pixels,
          dirty: unionBounds(previous?.dirty ?? undefined, result.dirty) } : null);
        setRegionPreview({ tolerance, count: result.changed });
      }
    } else {
      const incoming = wandSelection(gesture.pixels, width, height, seed, options);
      const result = combineSelections(gesture.previous, incoming, gesture.mode);
      gesture.result = result;
      if (show) {
        const { pixels: tint, count } = selectionTint(result);
        setRegionPreview({ tolerance, count, selection: result, tint });
      }
    }
    gesture.applied = tolerance;
  }

  function scheduleRegion(gesture: RegionGesture) {
    if (gesture.tick || gesture.tolerance === gesture.applied) return;
    gesture.tick = requestAnimationFrame(() => {
      gesture.tick = 0;
      if (active.current?.gesture !== gesture) return;
      try { evaluateRegion(gesture, true); }
      catch (error) { endGesture(true); props.onError(error); }
    });
  }

  function beginRegion(event: PointerEvent<HTMLDivElement>, seed: Point, originX: number,
    action: { tool: "fill"; target: PaintTarget; color: Color } | { tool: "wand"; mode: SelectionMode }) {
    if (!brushCheck.ok) return props.onError(brushCheck.error);
    // Keep the starting sample and selection fixed. A later preview must never sample its own paint.
    const sample = props.regionSample ?? props.sample;
    if (((brush.sampleMerged && !materialEditing) || (action.tool === "wand" && !props.target))
      && sample?.length !== width * height * 4) {
      return props.onError(new AppError("INVALID_INPUT", label("无法获取合成图像，请检查可见图层后重试。",
        "Cannot sample the merged image. Check the visible layers and try again.")));
    }
    const options = {
      contiguous: brush.contiguous, diagonal: brush.diagonal, closeGap: brush.closeGap, regionOffset: brush.regionOffset,
      sampleMerged: brush.sampleMerged && !materialEditing, mergedPixels: sample,
      wrapX: tileConfig.wrapX, wrapY: tileConfig.wrapY,
    };
    const base = { kind: "region" as const, seed, originX, initial: brush.tolerance, tolerance: brush.tolerance, tick: 0 };
    const gesture: RegionGesture = action.tool === "fill"
      ? { ...base, ...action, options: { ...options, selection, symmetry, normalInvertY, alphaLock: action.target.alphaLock } }
      : { ...base, ...action, options, pixels: props.target?.pixels ?? sample, previous: selection };
    capture(event, gesture);
    scheduleRegion(gesture);
  }

  function finishRegion(gesture: RegionGesture, cancel: boolean) {
    cancelAnimationFrame(gesture.tick);
    setRegionPreview(null);
    if (gesture.tool === "fill") clearDraft();
    if (cancel) return;
    try {
      // A quick click can finish before the first preview frame.
      evaluateRegion(gesture, false);
      if (gesture.tool === "fill") {
        const result = gesture.result;
        if (result?.dirty) props.onPaint(gesture.target, result.pixels, result.dirty, formatColor(packRgba(...gesture.color)));
        else if (gesture.options.selection) {
          let hit = false;
          visitBrushPixels(width, height, [gesture.seed], gesture.options, () => { hit = true; });
          if (!hit) reportSelectionMiss();
        }
      } else props.onSelect(gesture.result ?? null);
      if (gesture.tolerance !== gesture.initial) props.onTolerance(gesture.tolerance, gesture.tool);
    } catch (error) { props.onError(error); }
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (active.current || ![0, 1, 2].includes(event.button)) return;
    if (selectionMiss) setSelectionMiss(false);
    rememberPointer(event);
    const modifier = (event.target as Element).closest<HTMLElement>("[data-canvas-handle]")?.dataset.canvasHandle;
    const { at, source, point, inside, inTile, projected } = pointer(event);
    if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) {
      return props.onError(new AppError("INVALID_INPUT", label("指针坐标无效，请重试。", "Invalid pointer position. Try again.")));
    }
    if (props.onPickLayer) {
      // Never start a drag or a brush stroke, even if the key is released before pen-up.
      event.preventDefault();
      pane.current!.focus({ preventScroll: true });
      if (event.button === 0 && projected) props.onPickLayer(projected);
      return;
    }
    if (event.button === 1 || (event.button === 0 && (space || (tool === "hand" && !floating && !props.onStampBox)))) {
      event.preventDefault();
      pane.current!.focus({ preventScroll: true });
      capture(event, { kind: "pan", origin: at, pan: viewport.pan, zoom });
      setPointerAction("pan");
      return;
    }
    if (props.onStampBox) {
      event.preventDefault();
      pane.current!.focus({ preventScroll: true });
      if (event.button === 2) props.onStampBox(null);
      if (event.button !== 0 || !inside) return;
      const bounds = rectBetween(point, point);
      capture(event, { kind: "stampBox", origin: point, bounds });
      setStampBox(bounds);
      return;
    }
    if (tool === "metadata" && !modifier && (event.target as Element).closest("svg[aria-label]")) return;
    event.preventDefault();
    pane.current!.focus({ preventScroll: true });
    const axis = (event.target as Element).getAttribute("data-guide-axis");
    if (event.button === 0 && props.guides && props.onGuides && !props.guides.locked) {
      if (modifier?.startsWith("guide:")) {
        const gid = modifier.slice(6);
        const found = props.guides.items.find((item) => item.id === gid);
        if (found) {
          capture(event, { kind: "guide", guide: found, start: props.guides, grab: found.axis === "x" ? source.x : source.y });
          setHandleDrag(found.axis === "x" ? "guideX" : "guideY");
          setActiveGuideId(found.id);
          setHover(null);
          return;
        }
      }
      if (axis === "x" || axis === "y") {
        const initialPos = Math.round(clamp(axis === "x" ? source.x : source.y, 0, axis === "x" ? width : height));
        const created: CanvasGuide = { id: `guide_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, axis, pos: initialPos };
        const nextGuides: GuidesState = { ...props.guides, visible: true, items: [...props.guides.items, created] };
        props.onGuides(nextGuides);
        capture(event, { kind: "guide", guide: created, start: props.guides });
        setHandleDrag(axis === "x" ? "guideX" : "guideY");
        setActiveGuideId(created.id);
        setHover(null);
        return;
      }
    }
    // A locked ruler or a secondary click on a scale must not reach the active tool.
    if (axis) return;
    if (event.button === 0 && (modifier === "axisX" || modifier === "axisY" || modifier === "center")) {
      capture(event, { kind: "axis", axis: modifier, start: symmetry, origin: source });
      setHandleDrag(modifier);
      setHover(null);
      return;
    }
    if (event.button === 0 && modifier?.startsWith("light:") && props.pbr) {
      capture(event, { kind: "light", start: props.pbr, index: Number(modifier.slice(6)), origin: source });
      setHandleDrag("light");
      setHover(null);
      return;
    }
    // Tile stamps and reference drags bypass the raster paint target.
    if (materialBlocked) return;
    if (curve.current) {
      if (event.button === 0 && modifier?.startsWith("curve:")) {
        const index = Number(modifier.slice(6));
        capture(event, { kind: "curve", index, start: curve.current.points[index], origin: source });
        setHandleDrag("curve");
        setHover(null);
      } else finishCurve(event.button === 2);
      return;
    }
    if (floating) {
      if (event.button !== 0) return;
      if (modifier || inRect(source, floating.image.bounds)) {
        const handle = modifier?.startsWith("shear-") && !event.ctrlKey && !event.metaKey ? modifier.slice(6) : modifier ?? "move";
        capture(event, { kind: "float", origin: source, start: floating, handle });
        setHandleDrag("float");
        setHover(null);
      } else {
        props.onDropFloat();
      }
      return;
    }
    const lassoEdge = tool === "lasso" && at.x >= LEFT && at.y >= TOP
      && source.x >= 0 && source.x <= width && source.y >= 0 && source.y <= height;
    if (!inTile && !lassoEdge) return;
    props.onPause();
    if (tool === "move" && projected) {
      const ids = props.onBeginMove(projected, event.button === 2 ? { x: event.clientX, y: event.clientY } : null, event.ctrlKey || event.metaKey);
      if (!ids) return;
      const geometry = moveGeometry(doc, ids, props.move.snap, props.guides);
      if (!geometry) {
        props.onMoveError(new Error(label("没有可移动的可见像素，请检查图层锁定和可见性。", "No movable ink. Check locks and visibility.")));
        return;
      }
      const delta = moveDelta(geometry, { x: 0, y: 0 }, 0, false);
      capture(event, { kind: "layers", origin: point, geometry, ids, delta, tick: 0 });
      setLayerDrag({ geometry, delta });
      return;
    }
    const secondary = event.button === 2;
    const { right: rightAction, tiles: tileBrush, size } = props.context;
    const selecting = isSelectionTool(tool);
    const layer = doc.layers[props.layer];
    if (event.altKey && secondary && projected && isFreehand(tool) && size) {
      if (!brushCheck.ok) return props.onError(brushCheck.error);
      const sample = sampledColor(projected, rightAction !== "picker");
      const initial = effectiveSize(brush, tool === "spray" || tool === "jumble");
      setPointerAction(rightAction === "picker" ? "fg" : "bg");
      capture(event, { kind: "size", origin: at.x, initial, size: initial, tool, moved: false, sample, secondary: rightAction !== "picker" });
      return;
    }
    if (secondary && rightAction === "picker" && projected && !selecting && tool !== "picker") {
      startSample(event, projected, at, false);
      return;
    }
    if (tileBrush && projected && !(tileBrush.mode === "pixel" && event.altKey)) {
      if (!isLayerEffectivelyVisible(doc.layers, props.layer)) return;
      const resolved = tryGetTilemapContext(doc, layer.id, props.frame);
      if (!resolved.ok) return props.onError(resolved.error);
      const grid = resolved.value;
      if (!grid) return;
      if (tool === "picker" || event.altKey) {
        const raw = pickTileAt(grid, Math.floor(projected.x / grid.tileset.tileW), Math.floor(projected.y / grid.tileset.tileH));
        if (!raw || !(raw & TILE_INDEX_MASK)) return;
        props.onTiles({ ...tileBrush, tilesetId: grid.tileset.id, stamp: { width: 1, height: 1, cells: Uint32Array.of(raw) } });
      } else {
        if (isLayerEffectivelyLocked(doc.layers, props.layer)) return;
        const erase = tool === "eraser" || secondary && rightAction === "eraser";
        const ink = erase ? 0 : tryParseColor(secondary ? bg : fg);
        if (ink === undefined) return props.onError(new AppError("INVALID_INPUT",
          label("请重新选择绘制颜色。", "Choose a valid paint color.")));
        const color = unpackRgba(ink);
        const gesture: TileGesture = { kind: "tile", base: doc, doc, layerId: layer.id, frame: props.frame,
          onlyCell: tileBrush.mode === "pixel" && tileBrush.onlyCell
            ? tileEditBounds(projected, grid.tileset.tileW, grid.tileset.tileH) : undefined,
          last: point, erase, fill: tool === "fill", color, tiles: tileBrush, selection };
        capture(event, gesture);
        paintTiles(gesture, point);
      }
      return;
    }
    if ((tool === "picker" || (event.altKey && !selecting)) && projected) {
      startSample(event, projected, at, secondary);
      return;
    }
    if (selecting) {
      if ((!inside && !lassoEdge) || secondary) {
        if (tool === "lasso" && brush.polygon) closePolygon(secondary);
        return;
      }
      const mode = selectionMode(props.selectionOptions.mode, event);
      if (mode === "replace" && !polygon.current && selection && isSelected(selection, point.x, point.y)) {
        const copy = event.ctrlKey || event.metaKey;
        if (props.selectionOptions.outline && !copy) {
          capture(event, { kind: "outline", origin: source, previous: selection });
          return;
        }
        const edit = props.onBeginFloat(copy);
        if (edit) capture(event, { kind: "float", origin: source, start: edit, handle: "move", fresh: true });
        return;
      }
      if (tool === "wand") {
        beginRegion(event, point, at.x, { tool: "wand", mode });
      } else if (tool === "lasso" && brush.polygon) {
        const state = polygon.current ?? { points: [], previous: selection, mode };
        const first = state.points[0];
        const vertex = lassoVertex(source, width, height);
        if (first && state.points.length >= 3 && (event.detail > 1
          || Math.hypot(vertex.x - first.x, vertex.y - first.y) * zoom <= Math.min(8, zoom * Math.min(width, height) / 2))) {
          closePolygon();
        } else {
          state.points.push(vertex);
          polygon.current = state;
          setPolyline(state.points.slice());
        }
      } else {
        const lasso = tool === "lasso";
        capture(event, { kind: "selection", origin: point, points: lasso ? [lassoVertex(source, width, height)] : [],
          previous: selection, mode, lasso });
        if (!lasso) props.onSelect(combineSelections(selection, marquee(props.selectionOptions.shape, rectBetween(point, point), width, height), mode));
      }
      return;
    }
    if (!materialEditing && !props.target && layer?.refImage && canTransformReference(doc, props.layer) && event.button === 0
      && tool !== "metadata") {
      const { x, y } = layer.refImage;
      capture(event, { kind: "reference", layerId: layer.id, start: { x, y }, origin: source, current: { x, y } });
      return;
    }
    const target = props.target;
    if (tool === "text") {
      if (target && !secondary && inside) props.onText(point);
      return;
    }
    if (!target) return;
    // Data channels need exact byte replacement. Emission stores strength in alpha.
    const allowSoft = props.allowSoftBrush !== false && !target.channel && normalInvertY === undefined;
    const effectiveTool: Tool = secondary && rightAction === "eraser" ? "eraser"
      : tool === "brush" && !allowSoft ? "pencil" : tool;
    if (effectiveTool === "metadata" || (effectiveTool === "eraser" && target.alphaLock) || (effectiveTool !== "fill" && !hasBrush(effectiveTool))) return;
    // Ramp/hue shading uses a fixed footprint. Keep replacement pressure out of those modes.
    let settings = effectiveTool === "eraser" ? props.eraserBrush
      : effectiveTool === "shade" && brush.shadeMode !== "replace" ? { ...brush, pressure: "off" as const } : brush;
    const check = effectiveTool === "eraser" ? validateBrushSettings("eraser", settings) : brushCheck;
    if (!check.ok) return props.onError(check.error);
    if (effectiveTool === "eraser" && !allowSoft) settings = { ...settings, hardness: 100, opacity: 100 };
    const normalMode = effectiveTool === "pencil" && normalInvertY !== undefined ? props.normalBrush ?? "direction" : undefined;
    // App binds fg to the painted 3D layer's direction. The sprite track has its own wheel.
    const direction = target.channel === "normal" ? props.pbr?.normalColor : fg;
    const ink = tryParseColor(secondary ? bg : fg), other = tryParseColor(secondary ? fg : bg);
    if (ink === undefined || other === undefined) return props.onError(new AppError("INVALID_INPUT",
      label("请重新选择前景色和背景色。", "Choose the foreground and background colors again.")));
    const color = effectiveTool === "eraser" ? TRANSPARENT : normalMode ? normalDirectionColor(direction)
      : props.materialColor ?? unpackRgba(ink);
    const center = brushCenter(point, width, height, paintOptions);
    if (effectiveTool === "fill") {
      beginRegion(event, center, at.x, { tool: "fill", target, color });
      return;
    }
    const seed = strokeSeed(center, props.frame);
    const pressure = event.pointerType === "pen" && settings.pressure !== "off" ? event.pressure : undefined;
    if (pressure !== undefined && (!Number.isFinite(pressure) || pressure < 0 || pressure > 1)) return props.onError(new AppError("INVALID_INPUT",
      label("请检查笔压输入。", "Check the pen pressure input.")));
    const chainFrom = canChainStroke(effectiveTool) && event.shiftKey && lastStrokeEnd.current ? lastStrokeEnd.current : point;
    if (chainFrom !== point) settings = { ...settings, perfect: false, cleanup: false };
    const first = { point, pressure };
    const gesture: PaintGesture = { kind: "paint", target, tool: effectiveTool, origin: chainFrom, last: chainFrom, output: target.pixels, color,
      secondary, background: unpackRgba(other), brush: settings, pressure, random: createSeededRandom(seed),
      options: effectiveTool === tool ? paintOptions : { ...paintOptions, brush: createBrushMask(settings.width, settings.shape) },
      input: isFreehand(effectiveTool) ? new StrokeInput(first, settings.stabilizer) : undefined };
    if (selection?.bounds.w && effectiveTool !== "gradient") {
      // A sparse spray can randomly skip all pixels, even when centered in the selection.
      gesture.options.selectionContact = { hit: effectiveTool === "spray" && !!projected && isSelected(selection, projected.x, projected.y) };
    }
    if (effectiveTool === "stamp") {
      if (!props.stamp) return props.onError(new AppError("INVALID_INPUT",
        label("请先捕获或选择印章。", "Capture or select a stamp first.")));
      const { options } = gesture;
      const ready = tryCreateBufferedCustomBrushStroke(target.pixels, width, height, props.stamp, {
        ...options, foreground: color, tintMode: settings.stampTint, spacing: settings.stampSpacing, random: gesture.random,
        mapCenter: sample => brushCenter(sample, width, height, options),
        ...stampRandomness(settings.stampRandom), onDab: dab => { gesture.lastDab = dab; },
      });
      if (!ready.ok) return props.onError(ready.error);
      gesture.stamp = ready.value;
    }
    if (effectiveTool === "shade" && settings.shadeMode === "ramp") {
      const { colors } = parseBrushRamp(settings.ramp);
      if (colors.length) gesture.shadeRamp = colors;
      else {
        if (doc.palette.length < 2 || doc.palette.some(entry => tryParseColor(entry) === undefined)) {
          return props.onError(new AppError("INVALID_INPUT", label("请为明暗工具添加至少两种有效的色板颜色，或设置自定义色带。",
            "Add at least two valid palette colors or choose a custom shading ramp.")));
        }
        gesture.shadeRamp = doc.palette.slice().sort((a, b) => {
          const [r, g, blue] = unpackRgba(parseColor(a)), [rr, gg, bb] = unpackRgba(parseColor(b));
          return 2126 * (r - rr) + 7152 * (g - gg) + 722 * (blue - bb);
        });
      }
    }
    if (normalMode) {
      // The normal painter has its own reversible 1px tip.
      if (settings.width === 1 && (settings.perfect || settings.cleanup)) {
        gesture.normalTipContact = createTipContact(width, height, gesture.options);
      }
      gesture.pencil = createNormalStroke(target.pixels, width, height, settings,
        { ...gesture.options, mode: normalMode, direction,
          atlasTileSize: doc.material3d?.atlas ? doc.material3d.tileSize : undefined });
    }
    capture(event, gesture);
    setHover(projected ? { ...projected, raw: point } : null);
    paint(gesture, point, event.shiftKey && chainFrom === point,
      chainFrom === point ? [first] : [{ point: chainFrom, pressure }, first]);
  }

  function showPointer({ at, point, projected }: ReturnType<typeof pointer>, hideBrush: boolean) {
    pointerAt.current = at;
    if (hideBrush) {
      setHover((last) => last === null ? last : null);
    } else {
      setHover(last => !projected ? null : last?.raw?.x === point.x && last.raw.y === point.y
        && last.x === projected.x && last.y === projected.y ? last : { ...projected, raw: point });
    }
    if (hideBrush || !projected) props.onHover(projected);
  }

  function nudgePointer(x: number, y: number) {
    const entry = active.current;
    if (!entry) return false;
    const { gesture } = entry;
    // A resize, rotation or other captured tool owns its input until release.
    if (gesture.kind === "layers" || gesture.kind === "outline" || (gesture.kind === "float" && gesture.handle === "move")) {
      const pointer = entry.pointerDelta ?? { ...ORIGIN, guideX: undefined, guideY: undefined };
      const previous = entry.nudge ?? ORIGIN;
      if (gesture.kind === "outline") {
        // Step from the visible edge, even if the cursor has gone past the canvas.
        const mask = moveOutline(gesture.previous, { x: pointer.x + previous.x, y: pointer.y + previous.y }, width, height);
        const next = moveOutline(mask, { x, y }, width, height);
        entry.nudge = { x: next.bounds.x - gesture.previous.bounds.x - pointer.x,
          y: next.bounds.y - gesture.previous.bounds.y - pointer.y };
      } else entry.nudge = { x: previous.x + x, y: previous.y + y };
      previewMove(entry, pointer);
    }
    return true;
  }

  function previewMove(entry: ActiveGesture, pointerDelta: ReturnType<typeof moveDelta>) {
    const current = entry.gesture;
    // Snap and constrain the pointer first. Keyboard steps remain exact even on pointerup.
    entry.pointerDelta = pointerDelta;
    const offset = entry.nudge ?? ORIGIN;
    const delta = { x: pointerDelta.x + offset.x, y: pointerDelta.y + offset.y,
      guideX: offset.x ? undefined : pointerDelta.guideX, guideY: offset.y ? undefined : pointerDelta.guideY };
    if (current.kind === "layers") {
      if (delta.x === current.delta.x && delta.y === current.delta.y && delta.guideX === current.delta.guideX
        && delta.guideY === current.delta.guideY) return;
      current.delta = delta;
      if (!current.tick) current.tick = requestAnimationFrame(() => {
        current.tick = 0;
        if (active.current !== entry) return;
        setLayerDrag({ geometry: current.geometry, delta: current.delta });
        try {
          // Auto-pick can change the active layer after pointer-down. Bind on the first preview.
          if (current.preview === undefined) {
            const target = props.target;
            const render = target?.layerId === current.ids[0] && props.variantId === null
              ? createLayerMovePreview(doc, current.ids, current.geometry.bounds) : null;
            current.preview = render && target ? { doc, target, render } : null;
          }
          if (current.preview) {
            const { target, render } = current.preview;
            if (doc === current.preview.doc && target === props.target && props.variantId === null) {
              const patch = render(current.delta);
              props.onDraft(patch.pixels === target.pixels ? null : { target, ...patch });
              return;
            }
            current.preview = null;
            props.onDraft(null);
          }
          // Preview just the displayed frame, even when moving the entire animation.
          const frame = doc.frames[props.frame];
          const base = { ...doc, activeFrame: 0, frames: [frame] };
          const moved = tryMovePixels(base, current.ids, [frame.id], current.delta, doc);
          if (!moved.ok) {
            endGesture(true);
            props.onMoveError(moved.error);
            return;
          }
          const preview = moved.value;
          if (preview === base) props.onDocumentDraft(null);
          else {
            const frames = doc.frames.slice();
            frames[props.frame] = preview.frames[0];
            props.onDocumentDraft({ ...preview, frames, activeFrame: props.frame });
          }
        } catch (error) {
          endGesture(true);
          props.onMoveError(error);
        }
      });
      return;
    }
    if (current.kind !== "outline" && current.kind !== "float") return;
    const b = current.kind === "outline" ? current.previous.bounds : current.start.image.bounds;
    if (current.kind === "outline") {
      const moved = moveOutline(current.previous, delta, width, height);
      if (delta.x !== moved.bounds.x - b.x) delta.guideX = undefined;
      if (delta.y !== moved.bounds.y - b.y) delta.guideY = undefined;
      delta.x = moved.bounds.x - b.x;
      delta.y = moved.bounds.y - b.y;
      if (moved.bounds.x !== selection?.bounds.x || moved.bounds.y !== selection?.bounds.y) props.onSelect(moved);
    } else if (floating?.image.bounds.x !== b.x + delta.x || floating?.image.bounds.y !== b.y + delta.y) {
      props.onFloat({ ...current.start, image: translateFloating(current.start.image, delta.x, delta.y) });
    }
    setSelectionDrag((prev) => prev?.x === delta.x && prev.y === delta.y &&
      prev.guideX === delta.guideX && prev.guideY === delta.guideY ? prev : delta);
  }

  function movePointer(event: PointerEvent<HTMLDivElement>) {
    // With multiple mouse buttons, only the last release emits pointerup.
    const entry = active.current;
    if (entry?.pointerId === event.pointerId && entry.mouseButton !== undefined
      && !(event.buttons & MOUSE_BUTTON_MASKS[entry.mouseButton])) {
      finish(event, false);
      return;
    }
    change(event);
  }

  function change(event: PointerEvent<HTMLDivElement>, releasing = false) {
    rememberPointer(event);
    const hit = pointer(event);
    const { at, source, sourceAt, point, projected } = hit;
    if (!Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y)) {
      if (active.current?.pointerId !== event.pointerId) return;
      endGesture(true);
      return props.onError(new AppError("INVALID_INPUT", label("指针坐标无效，请重试。", "Invalid pointer position. Try again.")));
    }
    const activeKind = active.current?.gesture.kind;
    if (event.altKey !== altHeld) setAltHeld(event.altKey);
    const onHandle = Boolean((event.target as Element).closest("[data-canvas-handle]"));
    showPointer(hit, onHandle || activeKind === "light" || activeKind === "axis" || activeKind === "guide"
      || activeKind === "curve" || activeKind === "float" || activeKind === "pan");
    if (active.current?.pointerId !== event.pointerId) return;
    const current = active.current.gesture;
    switch (current.kind) {
      case "region":
        current.tolerance = dragTolerance(current.initial, at.x - current.originX);
        if (!releasing) scheduleRegion(current);
        break;
      case "sample":
        if (releasing && projected) current.confirmed = projected;
        break;
      case "size": {
        const delta = at.x - current.origin;
        if (!current.moved) {
          if (Math.abs(delta) < 4) break;
          current.moved = true;
          setPointerAction("size");
        }
        const min = current.tool === "spray" || current.tool === "jumble" ? 2 : 1;
        current.size = clamp(current.initial + Math.round(delta / 8), min, 32);
        setTipSize(current.size);
        break;
      }
      case "layers": {
        const delta = moveDelta(current.geometry, { x: point.x - current.origin.x, y: point.y - current.origin.y },
          props.move.snap && !event.altKey ? Math.min(4, 5 / zoom) : 0, event.shiftKey);
        previewMove(active.current, delta);
        break;
      }
      case "pan":
        props.onViewport({ zoom: current.zoom, pan: { x: current.pan.x + at.x - current.origin.x, y: current.pan.y + at.y - current.origin.y } });
        break;
      case "stampBox": {
        current.bounds = rectBetween(current.origin, {
          x: clamp(point.x, 0, width - 1), y: clamp(point.y, 0, height - 1),
        });
        setStampBox(current.bounds);
        break;
      }
      case "selection": {
        const end = current.lasso ? lassoVertex(source, width, height)
          : { x: clamp(point.x, 0, width - 1), y: clamp(point.y, 0, height - 1) };
        if (current.last?.x === end.x && current.last.y === end.y) break;
        current.last = end;
        const last = current.points.at(-1)!;
        if (current.lasso && (last.x !== end.x || last.y !== end.y)) {
          current.points.push(end);
          setPolyline(current.points.slice());
        }
        const incoming = current.lasso ? lassoSelection(current.points, width, height)
          : marquee(props.selectionOptions.shape, rectBetween(current.origin, end), width, height);
        if (!current.lasso || current.points.length > 2) props.onSelect(combineSelections(current.previous, incoming, current.mode));
        break;
      }
      case "outline":
      case "float": {
        const dx = Math.round(source.x - current.origin.x), dy = Math.round(source.y - current.origin.y);
        if (current.kind === "outline" || current.handle === "move") {
          const b = current.kind === "outline" ? current.previous.bounds : current.start.image.bounds;
          const delta = selectionDelta(b, { x: dx, y: dy }, width, height, props.guides,
            props.selectionOptions.snap, zoom, event.shiftKey, event.altKey);
          previewMove(active.current, delta);
          break;
        }
        const { image, aspect } = current.start;
        const b = image.bounds;
        let result: Result<FloatingSelection>;
        let resized = false;
        if (current.handle === "rotate") {
          const angle = (p: Point) => Math.atan2(p.y - image.pivot.y, p.x - image.pivot.x) * 180 / Math.PI;
          const step = event.shiftKey ? 15 : 1;
          const degrees = Math.round((angle(source) - angle(current.origin)) / step) * step;
          result = tryRotateFloating(image, degrees, brush.rotation, targetNormalInvertY(doc, current.start.target));
        } else if (current.handle.startsWith("shear-")) {
          const horizontal = current.handle.endsWith("n") || current.handle.endsWith("s");
          result = trySkewFloating(image,
            horizontal ? clamp(dx / Math.max(1, b.h / 2), -4, 4) * (current.handle.endsWith("n") ? -1 : 1) : 0,
            horizontal ? 0 : clamp(dy / Math.max(1, b.w / 2), -4, 4) * (current.handle.endsWith("w") ? -1 : 1), brush.rotation);
        } else {
          const bounds = resizeBounds(b, current.handle, { x: dx, y: dy }, aspect ?? (event.shiftKey ? b.w / b.h : undefined));
          const last = floating?.image.bounds;
          if (last && last.w === bounds.w && last.h === bounds.h && last.x === bounds.x && last.y === bounds.y) break;
          result = tryScaleFloating(image, bounds);
          resized = true;
        }
        if (!result.ok) {
          endGesture(true);
          return props.onError(result.error);
        }
        const next = result.value;
        props.onFloat({ ...current.start, image: next, aspect: resized ? aspect : aspect && next.bounds.w / next.bounds.h });
        break;
      }
      case "guide": {
        if (!props.guides || !props.onGuides) break;
        // At high zoom the artwork can extend behind the ruler itself.
        const vertical = current.guide.axis === "x";
        // Preserve the grab offset within a guide's 9px hit area, including
        // clicks just outside the first or last column at low zoom.
        const position = vertical ? source.x : source.y;
        const coordinate = current.grab === undefined ? position : current.guide.pos + (position - current.grab);
        const raw = Math.round(coordinate);
        const insideRange = (vertical ? at.x >= LEFT : at.y >= TOP) && coordinate >= 0 && raw <= (vertical ? width : height);
        if (!insideRange && current.grab === undefined && releasing) {
          props.onGuides(current.start);
          break;
        }
        const nextItems = insideRange
          ? props.guides.items.some((g) => g.id === current.guide.id)
            ? props.guides.items.map((g) => (g.id === current.guide.id ? { ...g, pos: raw } : g))
            : [...props.guides.items, { ...current.guide, pos: raw }]
          : props.guides.items.filter((g) => g.id !== current.guide.id);
        props.onGuides({ ...props.guides, items: nextItems });
        break;
      }
      case "axis": {
        const { start, origin, axis } = current;
        const dx = axis === "axisY" ? 0 : Math.round((source.x - origin.x) * 2) / 2;
        const dy = axis === "axisX" ? 0 : Math.round((source.y - origin.y) * 2) / 2;
        if (!dx && !dy) {
          if (symmetry !== start) props.onSymmetry(start);
        } else if (axis === "center") {
          props.onSymmetry({ ...start, center: {
            x: clamp((start.center?.x ?? (width - 1) / 2) + dx, 0, width - 1),
            y: clamp((start.center?.y ?? (height - 1) / 2) + dy, 0, height - 1),
          } });
        } else {
          const extent = axis === "axisX" ? width : height;
          props.onSymmetry({ ...start, [axis]: clamp((start[axis] ?? extent / 2) + (axis === "axisX" ? dx : dy), 0, extent) });
        }
        break;
      }
      case "light": {
        const { scene } = current.start;
        const dx = source.x - current.origin.x, dy = source.y - current.origin.y;
        if (!dx && !dy) {
          if (props.pbr !== current.start) props.onPbr(current.start);
          break;
        }
        if (current.index < 0 && scene.directional) {
          const { lx, ly } = directionalHandle(scene.directional, width, height);
          const { azimuth, elevation } = directionFromHandle({ x: lx + dx, y: ly + dy }, width, height);
          props.onPbr({ ...current.start, preset: "", scene: { ...scene, directional: { ...scene.directional, azimuth, elevation } } });
        } else props.onPbr({ ...current.start, preset: "", scene: { ...scene, points: scene.points?.map((point, i) =>
          current.index === i ? { ...point, lx: clamp(point.lx + dx, 0, width), ly: clamp(point.ly + dy, 0, height) } : point) } });
        break;
      }
      case "curve": {
        if (!curve.current) break;
        const { start, origin, index } = current;
        const dx = Math.round(source.x - origin.x), dy = Math.round(source.y - origin.y);
        const x = dx ? clamp(start.x + dx, 0, width - 1) : start.x;
        const y = dy ? clamp(start.y + dy, 0, height - 1) : start.y;
        const last = curve.current.points[index];
        if (x !== last.x || y !== last.y) updateCurve(curve.current, curve.current.points.map((old, i) => index === i ? { x, y } : old));
        break;
      }
      case "tile":
        if (projected && (current.last.x !== point.x || current.last.y !== point.y)) paintTiles(current, point);
        break;
      case "reference":
        current.current = { x: current.start.x + source.x - current.origin.x, y: current.start.y + source.y - current.origin.y };
        props.onReferencePreview({ id: current.layerId, ...current.current });
        break;
      case "paint": {
        const bounded = (x: number, y: number) => ({
          x: clamp(x, -width, width * 2 - 1), y: clamp(y, -height, height * 2 - 1),
        });
        const end = bounded(point.x, point.y);
        if (current.input) {
          const samples: StrokeSample[] = [];
          const pen = event.pointerType === "pen" && current.brush.pressure !== "off";
          const coalesced = !releasing && event.type === "pointermove" ? event.nativeEvent.getCoalescedEvents?.() : undefined;
          if (coalesced?.length) {
            for (const e of coalesced) {
              const sample = sourceAt(e);
              if (!Number.isFinite(sample.x) || !Number.isFinite(sample.y)) {
                endGesture(true);
                return props.onError(new AppError("INVALID_INPUT", label("指针坐标无效，请重试。", "Invalid pointer position. Try again.")));
              }
              const p = bounded(Math.floor(sample.x), Math.floor(sample.y));
              current.input.append(samples, p, pen ? e.pressure : undefined);
            }
          }
          if (!coalesced?.length || current.input.raw.x !== end.x || current.input.raw.y !== end.y) {
            current.input.append(samples, end, pen ? event.pressure : undefined, releasing);
          }
          if (samples.length) paint(current, samples[samples.length - 1].point, false, samples);
        } else if (current.last.x !== end.x || current.last.y !== end.y || isShape(current.tool)) {
          paint(current, end, event.shiftKey);
        }
        break;
      }
    }
  }

  function endGesture(cancel: boolean) {
    const entry = active.current;
    if (!entry) return;
    const { pointerId, gesture } = entry;
    active.current = null;
    if (pane.current?.hasPointerCapture(pointerId)) pane.current.releasePointerCapture(pointerId);
    setPointerAction(null);
    setHandleDrag(null);
    setSelectionDrag(null);
    setActiveGuideId(null);
    if (gesture.kind === "stampBox") {
      setStampBox(null);
    } else if (gesture.kind === "region") {
      finishRegion(gesture, cancel);
    } else if (gesture.kind === "paint") {
      if (!cancel && gesture.input) {
        const samples: StrokeSample[] = [];
        gesture.input.append(samples, gesture.input.raw, undefined, true);
        if (samples.length) paint(gesture, gesture.input.raw, false, samples);
      }
      if (!cancel) flushPaint(gesture);
      setTipSize(null);
      if (!cancel && canChainStroke(gesture.tool)) {
        lastStrokeEnd.current = gesture.last;
      }
      if (gesture.tool === "bezier" && !cancel) {
        const points = curveControls(gesture.origin, gesture.last, gesture.brush.curveDegree);
        curve.current = { stroke: gesture, points };
        setCurvePoints(points);
      } else {
        setCurvePoints([]);
        clearDraft();
        if (!cancel && gesture.dirty) props.onPaint(gesture.target, gesture.output, gesture.dirty,
          gesture.color[3] && gesture.tool !== "jumble" && gesture.tool !== "shade" ? formatColor(packRgba(...gesture.color)) : undefined);
        else if (!cancel && gesture.options.selectionContact?.hit === false) reportSelectionMiss();
      }
    } else if (gesture.kind === "sample") {
      if (!cancel && gesture.confirmed) props.onColor(sampledColor(gesture.confirmed, gesture.secondary), gesture.secondary);
    } else if (gesture.kind === "size") {
      setTipSize(null);
      if (!cancel && gesture.moved) props.onBrushSize(gesture.size, gesture.tool);
      else if (!cancel) props.onColor(gesture.sample, gesture.secondary);
    } else if (gesture.kind === "layers") {
      cancelAnimationFrame(gesture.tick);
      setLayerDrag(null);
      if (gesture.preview) props.onDraft(null);
      props.onDocumentDraft(null);
      if (!cancel) props.onMove(gesture.ids, gesture.delta);
    } else if (gesture.kind === "tile") {
      props.onDocumentDraft(null);
      if (!cancel && gesture.doc !== gesture.base) props.onTilePaint(gesture.base, gesture.doc);
      else if (!cancel && gesture.tiles.mode === "pixel" && !gesture.hitSelection) reportSelectionMiss();
    } else if (gesture.kind === "selection" || gesture.kind === "outline") {
      setPolyline([]);
      if (cancel) props.onSelect(gesture.previous);
    } else if (gesture.kind === "reference") {
      props.onReferencePreview(null);
      if (!cancel && (gesture.current.x !== gesture.start.x || gesture.current.y !== gesture.start.y)) {
        props.onReferenceMove(gesture.layerId, gesture.current.x, gesture.current.y);
      }
    } else if (cancel) {
      if (gesture.kind === "float") props.onFloat(gesture.fresh ? null : gesture.start);
      if (gesture.kind === "axis") props.onSymmetry(gesture.start);
      if (gesture.kind === "guide" && props.onGuides) props.onGuides(gesture.start);
      if (gesture.kind === "light") props.onPbr(gesture.start);
      if (gesture.kind === "curve" && curve.current) updateCurve(curve.current,
        curve.current.points.map((point, i) => i === gesture.index ? gesture.start : point));
    }
    if (entry.pendingSize) setSize(entry.pendingSize);
    if (!cancel && entry.pendingZoom !== undefined) setZoom(entry.pendingZoom);
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancel: boolean) {
    const entry = active.current;
    if (event.pointerId !== entry?.pointerId) return;
    // If the release itself was missed, keep the last known point of the stroke.
    const released = !cancel && (entry.mouseButton === undefined || event.button === entry.mouseButton);
    if (released) change(event, true);
    // Only an explicit release can capture a stamp. Settling a tab or losing focus must not.
    const sample = released && entry === active.current && entry.gesture.kind === "stampBox" ? entry.gesture.bounds : null;
    endGesture(cancel);
    if (sample) props.onStampBox?.(sample);
  }

  const clippingMove = layerDrag && (
    (!tileConfig.wrapX && (layerDrag.geometry.bounds.x + layerDrag.delta.x < 0 ||
      layerDrag.geometry.bounds.x + layerDrag.geometry.bounds.w + layerDrag.delta.x > width)) ||
    (!tileConfig.wrapY && (layerDrag.geometry.bounds.y + layerDrag.delta.y < 0 ||
      layerDrag.geometry.bounds.y + layerDrag.geometry.bounds.h + layerDrag.delta.y > height)));
  const checker = "checker-" + props.checker;
  const drawing = active.current?.gesture;
  const tip = drawing?.kind === "paint" ? drawing : null;
  const tipTool = drawing?.kind === "size" ? drawing.tool : tip?.tool ?? tool, tipBrush = tip?.brush ?? brush;
  const scatter = tipTool === "spray" || tipTool === "jumble";
  const tipExtent = isSolidShape(tipTool, tipBrush) ? 1 : tipSize ?? effectiveSize(tipBrush, scatter);
  const tipMask = useMemo(() => !brushCheck.ok && !tip ? undefined : scatter ? sprayMask(tipExtent)
    : createBrushMask(tipExtent, tipBrush.shape), [brushCheck.ok, tip, scatter, tipExtent, tipBrush.shape]);
  const tilePick = props.context.tiles && props.context.tiles.mode !== "pixel";
  const pickingLayer = !!props.onPickLayer && !drawing;
  const picking = drawing?.kind === "sample" || (!pickingLayer && !materialBlocked && !drawing && !space && !floating && !tilePick && !curve.current
    && (tool === "picker" || (altHeld && !isSelectionTool(tool) && tool !== "move" && tool !== "hand" && tool !== "metadata")));
  const samplePreview = picking && !playing && hover ? sampledColor(hover, pointerAction === "bg") : undefined;
  useLayoutEffect(() => {
    if (hover) props.onHover(hover, samplePreview);
  }, [hover, samplePreview, props.onHover]);
  useLayoutEffect(() => {
    // Zoom and layout can move the art without a pointermove. Reproject only
    // idle input so a captured stroke keeps its original coordinate system.
    const client = lastClient.current;
    if (!client || active.current) return;
    const target = document.elementFromPoint(client.clientX, client.clientY);
    if (!target || !pane.current?.contains(target) || target.closest(".canvas-return")) {
      setHover(null);
      props.onHover(null);
      return;
    }
    showPointer(pointer(client), !!target.closest("[data-canvas-handle]"));
  }, [boardX, boardY, zoom, size, width, height, tileConfig.wrapX, tileConfig.wrapY, props.controlBarDock, dragging]);
  const showTip = !props.onStampBox && !job && !pickingLayer && !picking && props.target && hasBrush(tipTool) && !floating && !space && !playing && !dragging && !handleDrag;
  const lastDab = tip?.lastDab, strokeOptions = tip?.options, tipTarget = tip?.target ?? props.target;
  const stampPreview = useMemo(() => {
    if (!showTip || !hover || tipTool !== "stamp" || !props.stamp
      || !validateStamp(props.stamp, tipBrush.stampSpacing, tipBrush.stampTint).ok) return null;
    const point = symmetry.mode === "radial" ? hover : hover.raw ?? hover;
    const dab = lastDab ?? placeStampDab(props.stamp, point, {
      ...stampRandomness(tipBrush.stampRandom), seed: strokeSeed(point, props.frame), normalInvertY, tintMode: tipBrush.stampTint,
    });
    const footprint = stampFootprint(width, height, dab, strokeOptions ?? {
      selection, symmetry, wrapX: tileConfig.wrapX, wrapY: tileConfig.wrapY,
    }, tipTarget?.alphaLock ? tipTarget.pixels : undefined);
    if (!footprint.mask.length) return null;
    const path = createOutlinePath(footprint)(zoom);
    return { bounds: footprint.bounds, path, tint: path ? null : selectionTint(footprint).pixels };
  }, [showTip, hover, tipTool, tipBrush.stampRandom, tipBrush.stampSpacing, tipBrush.stampTint, normalInvertY, lastDab, props.stamp, props.frame, tipTarget, strokeOptions, width, height,
    selection, symmetry, tileConfig.wrapX, tileConfig.wrapY, zoom]);
  const paintOutline = useMemo(() => {
    if (tipTool === "stamp") return stampPreview?.path;
    if (!showTip || !hover || !tipMask || (tipTarget?.alphaLock && tipTool === "eraser")) return "";
    return brushPath(width, height, hover.raw ?? hover,
      { brush: tipMask, selection, symmetry, wrapX: tileConfig.wrapX, wrapY: tileConfig.wrapY }, zoom,
      tipTarget?.alphaLock && canChainStroke(tipTool) ? tipTarget.pixels : undefined);
  }, [tipTool, tipTarget, stampPreview, showTip, hover, width, height, tipMask, selection, symmetry, tileConfig.wrapX, tileConfig.wrapY, zoom]);
  const overSelection = isSelectionTool(tool) && !space && hover && selection && props.selectionOptions.mode === "replace"
    && isSelected(selection, hover.x, hover.y);
  const cursor = props.onStampBox && !space && !dragging ? "crosshair"
    : pickingLayer ? "pointer" : dragging || handleDrag === "light" || handleDrag === "curve" || handleDrag === "center"
    ? "grabbing"
    : regionPreview || handleDrag === "axisX" || handleDrag === "guideX"
      ? "ew-resize"
      : handleDrag === "axisY" || handleDrag === "guideY"
        ? "ns-resize"
        : materialBlocked && !space && tool !== "hand" ? "not-allowed"
        : handleDrag === "float" || !space && (floating || overSelection || tool === "move")
          ? "move"
          : space || tool === "hand" ? "grab" : "crosshair";
  const floatBox = floating?.image.bounds;
  const floatStyle = floatBox ? { left: floatBox.x * zoom, top: floatBox.y * zoom,
    width: floatBox.w * zoom, height: floatBox.h * zoom } : undefined;
  // A short split can fit the art but clip the rotation knob. Shorten its
  // stem, and offset it from the north resize handle if both need the same row.
  const topRoom = floatStyle ? boardY + floatStyle.top - area.y : 21;
  const arm = Math.floor(topRoom) - 5;
  const rotateStyle = floatStyle && topRoom >= 0 && topRoom < 21 ? {
    top: -arm, "--rotate-stem": Math.max(0, arm - 5) + "px",
    left: arm < 10 && floatStyle.width >= 30 ? floatStyle.width / 2 + Math.min(14, floatStyle.width / 4) : undefined,
  } as CSSProperties : undefined;
  const clippedFloat = floatBox && outsideArtwork(floatBox, width, height, zoom);
  const onionBelow = useMemo(() => onion.filter((frame) => frame.placement === "below").map((frame) =>
    <Artwork key={frame.side + frame.distance} pixels={frame.pixels} width={width} height={height}
      tint={frame.tint} style={{ opacity: frame.opacity }} />), [onion, width, height]);
  const onionAbove = useMemo(() => onion.filter((frame) => frame.placement === "above").map((frame) =>
    <Artwork key={frame.side + frame.distance} pixels={frame.pixels} width={width} height={height}
      tint={frame.tint} style={{ opacity: frame.opacity }} />), [onion, width, height]);
  const center = { x: (symmetry.center?.x ?? (width - 1) / 2) + 0.5, y: (symmetry.center?.y ?? (height - 1) / 2) + 0.5 };
  const segments = radialSegments(symmetry);
  const radial = useMemo(() => symmetry.mode === "radial" ? Array.from({ length: segments }, (_, i) => {
    const angle = i / segments * Math.PI * 2;
    const length = Math.hypot(width, height);
    return "M" + center.x * zoom + " " + center.y * zoom + "l" + Math.cos(angle) * length * zoom + " " + Math.sin(angle) * length * zoom;
  }).join("") : "", [symmetry.mode, segments, center.x, center.y, width, height, zoom]);
  const tileLinesPath = useMemo(() => iso
    ? iso.map(({ start, end }) => "M" + start.x * zoom + " " + start.y * zoom + "L" + end.x * zoom + " " + end.y * zoom).join("")
    : grid.x.map((x) => "M" + x * zoom + " 0v" + boardH).join("")
      + grid.y.map((y) => "M0 " + y * zoom + "h" + boardW).join(""),
  [iso, grid, zoom, boardW, boardH]);
  const visibleGuides = useMemo(() => canvasGuides(props.guides, width, height), [props.guides, width, height]);
  const scene = props.pbr?.scene;
  const directional = scene?.directional;
  const lightMarkers = scene?.points?.map((point, i) => ({ ...point, i })) ?? [];
  const markers = directional ? [{ i: -1, color: directional.color, ...directionalHandle(directional, width, height) },
    ...lightMarkers] : lightMarkers;
  const artClass = props.valueCheck ? "value-check-art" : undefined;
  const delta = selectionDrag ?? layerDrag?.delta;
  const cropping = !!(clippedFloat || clippingMove);
  const moveClass = selectionDrag || clippedFloat ? "layer-move-delta selection-delta" : "layer-move-delta";
  const cropLabel = label("超出画布将裁切", "Outside pixels will be cropped");
  const feedback = regionPreview ? <output className="canvas-readout region-preview" aria-live="off">
    <span>{label("容差", "Tolerance")} <b>{regionPreview.tolerance}</b></span>
    <span>{wandPreview ? label("选中", "Selected") : label("填色", "Fill")} <b>{regionPreview.count}</b> px</span>
  </output> : drawing?.kind === "size" && drawing.moved ? <output className="canvas-readout brush-resize-value" aria-live="off">
    {scatter ? label("半径", "Radius") : label("笔宽", "Size")} {drawing.size} px
  </output> : delta ? <output className={"canvas-readout" + (cropping ? "" : " " + moveClass)} aria-live="off">
    ΔX {delta.x} · ΔY {delta.y} px
  </output> : null;
  return <div ref={pane} className={"canvas-viewport" + (props.valueCheck ? " value-check" : "")}
    tabIndex={0} aria-label={label("精灵画布", "Sprite canvas")} style={{ cursor }}
    data-keyboard-focus={keyboardFocus && !space && !dragging || undefined}
    onPointerDown={event => { begin(event); setKeyboardFocus(false); }}
    onContextMenu={(event) => event.preventDefault()} onPointerMove={movePointer}
    onPointerUp={(event) => finish(event, false)} onPointerCancel={(event) => finish(event, true)}
    onLostPointerCapture={(event) => finish(event, true)}
    onDoubleClick={() => { if (!props.onPickLayer) closePolygon(); }} onPointerEnter={event => { if (!active.current) change(event); }}
    onPointerLeave={() => { lastClient.current = null; setHover(null); props.onHover(null); }}>
    {samplePreview && props.picker.loupe && hover && <ColorLoupe doc={doc} point={hover}
      source={sourceForPicker} anchor={{ x: pointerAt.current.x + shiftX, y: pointerAt.current.y + shiftY }} color={samplePreview}
      secondary={pointerAction === "bg"} area={area} art={{ x: boardX, y: boardY, w: boardW, h: boardH }} />}
    {feedback && readout && createPortal(feedback, readout)}
    {selectionMiss && selection && !cropping && !picking && !feedback && !floating && !job && <output className="selection-miss" aria-live="polite">
      {label("选区外", "Outside selection")} · {[props.deselectShortcut, label("取消选区", "Deselect")].filter(Boolean).join(" ")}
    </output>}
    {cropping && <output className={"canvas-crop " + moveClass} aria-label={cropLabel}>
      <strong>{size.w < 100 ? label("将裁切", "Will crop")
        : size.w < 220 ? label("超出画布将裁切", "Will crop") : cropLabel}</strong>
    </output>}
    <div className="canvas-workarea">
      {tiles.map(({ x, y, opacity }) => <div key={x + ":" + y} className={"wrap-copy checker " + checker}
        style={{ left: boardX - LEFT + x * zoom, top: boardY - TOP + y * zoom, width: boardW, height: boardH, opacity }}>
        <WrapMirror width={width} height={height} className={artClass} source={mainCanvasRef} mirrors={wrapCanvases} />
      </div>)}
      <div className={"sprite-board checker " + checker} style={{
        left: boardX - LEFT, top: boardY - TOP, width: boardW, height: boardH, "--tile": Math.max(4, zoom * 4) + "px",
      } as CSSProperties}>
        <div className="board-content">
          {onionBelow}
          {!lighting && props.target?.channel === "emission" &&
            <Artwork pixels={props.sample} width={width} height={height} style={EMISSION_BACKDROP_STYLE} />}
          <Artwork pixels={pixels} width={width} height={height} className={artClass} patch={patch}
            canvasRef={mainCanvasRef} mirrors={wrapCanvases}
            label={label("当前帧合成", "Current frame composite")} />
          {onionAbove}
          {props.frameDiff && !playing && !materialEditing && !lighting && (
            <Artwork pixels={props.frameDiff} width={width} height={height} />
          )}
          {guide?.ok && <svg className="auto-tile-guide" aria-hidden viewBox={`0 0 ${width} ${height}`}
            width="100%" height="100%" preserveAspectRatio="none" shapeRendering="crispEdges"
            style={{ position: "absolute", inset: 0, pointerEvents: "none", opacity: 0.66 }}>
            {guide.value.map(({ d, fill }) => <path key={fill} d={d} fill={fill} />)}
          </svg>}
          {locatedTile && <div aria-hidden className="auto-tile-location" style={{
            position: "absolute", pointerEvents: "none", left: locatedTile.x * zoom, top: locatedTile.y * zoom,
            width: locatedTile.w * zoom, height: locatedTile.h * zoom, outline: "2px solid var(--accent)",
            outlineOffset: -2, boxShadow: "inset 0 0 0 3px var(--well)",
          }} />}
          {tint && tinted && <Artwork className="region-tint" pixels={tint} width={tinted.bounds.w} height={tinted.bounds.h}
            style={{ left: tinted.bounds.x * zoom, top: tinted.bounds.y * zoom,
              width: tinted.bounds.w * zoom, height: tinted.bounds.h * zoom }} />}
          {stampPreview?.tint && <Artwork className="region-tint" pixels={stampPreview.tint}
            width={stampPreview.bounds.w} height={stampPreview.bounds.h}
            style={{ left: stampPreview.bounds.x * zoom, top: stampPreview.bounds.y * zoom,
              width: stampPreview.bounds.w * zoom, height: stampPreview.bounds.h * zoom }} />}
          {props.grid && zoom >= 4 && <div className="pixel-grid" style={{ "--pixel": zoom + "px" } as CSSProperties} />}
          {doc.layers[props.layer]?.kind === "raster" && <div aria-hidden className="tile-cut-preview"
            style={{ backgroundSize: `${tileConfig.gridW * zoom}px ${tileConfig.gridH * zoom}px` }} />}
          <svg className="board-vectors" width={boardW} height={boardH} aria-hidden>
            {props.materialCursor && !hover && <rect className="mat3d-marker" x={props.materialCursor.x * zoom}
              y={props.materialCursor.y * zoom} width={zoom} height={zoom} />}
            {selectionDrag && <g className="layer-move-outline selection-snap">
              {selectionDrag.guideX != null && <line x1={selectionDrag.guideX * zoom} x2={selectionDrag.guideX * zoom} y1="0" y2={boardH} />}
              {selectionDrag.guideY != null && <line x1="0" x2={boardW} y1={selectionDrag.guideY * zoom} y2={selectionDrag.guideY * zoom} />}
            </g>}
            {layerDrag && <g className="layer-move-outline">
              <rect x={(layerDrag.geometry.bounds.x + layerDrag.delta.x) * zoom}
                y={(layerDrag.geometry.bounds.y + layerDrag.delta.y) * zoom}
                width={layerDrag.geometry.bounds.w * zoom} height={layerDrag.geometry.bounds.h * zoom} />
              {layerDrag.delta.guideX != null && <line x1={layerDrag.delta.guideX * zoom} x2={layerDrag.delta.guideX * zoom} y1="0" y2={boardH} />}
              {layerDrag.delta.guideY != null && <line x1="0" x2={boardW} y1={layerDrag.delta.guideY * zoom} y2={layerDrag.delta.guideY * zoom} />}
            </g>}
            <path className="tile-lines" d={tileLinesPath} />
            {radial && <path className="radial-lines" d={radial} />}
            {!wandPreview && plane && outlinePath && <g transform={`translate(${plane.bounds.x * zoom} ${plane.bounds.y * zoom})`}>
              <path className="ants-base" d={outlinePath} /><path className="ants-light" d={outlinePath} />
            </g>}
            {stampBox && props.onStampBox && <rect className="stamp-capture-box" x={stampBox.x * zoom} y={stampBox.y * zoom}
              width={stampBox.w * zoom} height={stampBox.h * zoom} fill="var(--accent)" fillOpacity={0.14}
              stroke="var(--accent)" strokeWidth={1.5} strokeDasharray="5 2" />}
            {paintOutline && <g transform={stampPreview ? "translate(" + stampPreview.bounds.x * zoom + " " + stampPreview.bounds.y * zoom + ")" : undefined}>
              <path className="brush-base" d={paintOutline} /><path className="brush-light" d={paintOutline} />
            </g>}
            {polyline.length > 1 && <polyline className="lasso-path" points={polyline.map((p) => p.x * zoom + "," + p.y * zoom).join(" ")} />}
            {curvePoints.length > 1 && <polyline className="curve-guide"
              points={curvePoints.map(({ x, y }) => (x + 0.5) * zoom + "," + (y + 0.5) * zoom).join(" ")} />}
          </svg>
        </div>
        {(tool === "metadata" || props.overlay.visible || props.overlay.motionPath || doc.metadata.socketAttachments?.length) &&
          <Suspense fallback={null}><LazyMetadataOverlay {...props.overlay} metadata={doc.metadata} width={width} height={height}
            zoom={zoom} frameIndex={props.frame} frameCount={doc.frames.length} readOnly={!!props.onStampBox}
            active={tool === "metadata" && !pickingLayer && !space && !floating} /></Suspense>}
        {(symmetry.mode === "horizontal" || symmetry.mode === "both") &&
          <button type="button" className="symmetry-axis axis-x" data-canvas-handle="axisX" title={label("拖动水平对称轴", "Drag horizontal symmetry axis")}
            aria-label={label("水平对称轴", "Horizontal symmetry axis")} tabIndex={-1} style={{ left: (symmetry.axisX ?? width / 2) * zoom }} />}
        {(symmetry.mode === "vertical" || symmetry.mode === "both") &&
          <button type="button" className="symmetry-axis axis-y" data-canvas-handle="axisY" title={label("拖动垂直对称轴", "Drag vertical symmetry axis")}
            aria-label={label("垂直对称轴", "Vertical symmetry axis")} tabIndex={-1} style={{ top: (symmetry.axisY ?? height / 2) * zoom }} />}
        {visibleGuides.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`canvas-guide ${item.axis === "x" ? "guide-x" : "guide-y"}${props.guides?.locked ? " is-locked" : ""}${activeGuideId === item.id ? " is-dragging" : ""}`}
            data-canvas-handle={props.guides?.locked ? undefined : `guide:${item.id}`}
            aria-label={item.axis === "x" ? label(`垂直参考线 X=${item.pos}`, `Vertical guide X=${item.pos}`) : label(`水平参考线 Y=${item.pos}`, `Horizontal guide Y=${item.pos}`)}
            tabIndex={-1}
            style={item.axis === "x" ? { left: item.pos * zoom } : { top: item.pos * zoom }}
          >
            {activeGuideId === item.id && (
              <span className="canvas-guide-tag mono">{item.axis.toUpperCase()} {item.pos}</span>
            )}
          </button>
        ))}
        {radial && <button type="button" className="canvas-dot" data-canvas-handle="center" tabIndex={-1}
          aria-label={label("径向对称中心", "Radial symmetry center")} style={{ left: center.x * zoom, top: center.y * zoom }} />}
        {curvePoints.map(({ x, y }, index) => <button key={index} type="button" className="canvas-dot"
          data-canvas-handle={"curve:" + index} tabIndex={-1} aria-label={label("曲线控制点 ", "Curve control point ") + (index + 1)}
          style={{ left: (x + 0.5) * zoom, top: (y + 0.5) * zoom }} />)}
        {lighting && markers.map(({ i, lx, ly, color }) => <button key={i} type="button" className="light-marker"
          data-canvas-handle={"light:" + i} aria-label={i < 0 ? label("移动方向光", "Move directional light") : label("移动点光源 ", "Move point light ") + (i + 1)}
          tabIndex={-1} style={{ left: lx * zoom, top: ly * zoom, color: "rgb(" + color.join(",") + ")" }}><Sun size={17} /></button>)}
        {ink?.brushes ? <AgentBrushTips brushes={ink.brushes} selected={props.markedBrush}
          roster={job?.kind === "stream" ? job.info.brushes : undefined}
          layers={ink.doc.layers} zoom={zoom} width={boardW} height={boardH} />
          : agentTip && <span className="agent-tip" aria-hidden="true"
          style={{ left: (agentTip.x + 0.5) * zoom, top: (agentTip.y + 0.5) * zoom }}>
          <Pencil size={19} strokeWidth={2.2} />
        </span>}
        {floating && clippedFloat && <Artwork className="floating-overflow" style={clippedFloat}
          width={floating.image.bounds.w} height={floating.image.bounds.h} pixels={floating.image.pixels} />}
        {floatStyle && <div className="floating-frame" style={floatStyle} data-canvas-handle="move"
          data-narrow={floatStyle.width < 30 || undefined} data-short={floatStyle.height < 30 || undefined}>
          {["nw", "ne", "sw", "se", "rotate", "shear-n", "shear-s", "shear-w", "shear-e"].map((corner) =>
            <button key={corner} type="button" className={"transform-handle " + corner} data-canvas-handle={corner}
              style={corner === "rotate" ? rotateStyle : undefined}
              aria-label={corner === "rotate" ? label("自由旋转手柄", "Free rotate handle") : label("缩放手柄 ", "Transform handle ") + corner} tabIndex={-1} />)}
        </div>}
      </div>
    </div>
    {/* Off-board sockets and boxes can be centered for editing. Keep the target clear. */}
    {outOfView && (tool !== "metadata" || availH >= 88) && <button type="button" className="primary canvas-return"
      style={{ left: area.x + availW / 2, top: area.y + Math.min(24, availH / 2) }}
      aria-label={label("回到画布", "Return to canvas")}
      data-tip={[label("回到画布", "Return to canvas"), props.fitShortcut].filter(Boolean).join(" · ")}
      onPointerDown={event => event.stopPropagation()}
      onClick={() => { fit(); pane.current?.focus({ preventScroll: true }); }}>
      <Focus size={15} aria-hidden />
      {availW >= 172 && label("回到画布", "Return to canvas")}
      {props.fitShortcut && availW >= 70 && <kbd>{props.fitShortcut}</kbd>}
    </button>}
    <CanvasRulers width={width} height={height} zoom={zoom} boardX={boardX} boardY={boardY}
      pane={size} area={area} hover={hover}
      pinLeft={tileConfig.wrapX || !!floating} pinTop={tileConfig.wrapY || !!floating}
      canDrag={!!props.guides && !!props.onGuides && !props.guides.locked && !space && tool !== "hand"} />
  </div>;
});
