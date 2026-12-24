import { forwardRef, lazy, Suspense, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import { Sun } from "lucide-react";
import { Artwork, onionArt } from "./Artwork";
import type { ArtworkPatch } from "./Artwork";
import type { MetadataOverlayProps } from "./components/MetadataOverlay";
import type { PbrLightingView, TileLightView } from "./components/TileLightPanel";
import type { TilemapPaletteView } from "./components/TilemapPalette";
import { label } from "./ui";
import { createBrushMask, stampBrush, visitBrushPixels } from "./core/drawing/brushes";
import type { BrushOptions, BrushShape } from "./core/drawing/brushes";
import { stampDither } from "./core/drawing/dither";
import type { BayerMode, DitherPattern } from "./core/drawing/dither";
import { floodFill } from "./core/drawing/floodFill";
import { applyGradient } from "./core/drawing/gradient";
import { rasterizeBezier } from "./core/drawing/bezier";
import { isoGridLines, snapIsoLineEndpoint, snapIsoOrAxisEndpoint } from "./core/drawing/isoGrid";
import { pressureToBrushSize, pressureToDitherDensity } from "./core/drawing/pressure";
import type { PressureCurve } from "./core/drawing/pressure";
import { stampCustomBrush } from "./core/drawing/customBrush";
import type { CapturedCustomBrush } from "./core/drawing/customBrush";
import { stampJumble, stampSpray } from "./core/drawing/spray";
import { createSeededRandom } from "./core/drawing/random";
import { intersectRects, rasterLine, rectBetween } from "./core/drawing/geometry";
import { readColor } from "./core/drawing/pixels";
import { extendPixelPerfectStroke, startPixelPerfectStroke } from "./core/drawing/pixelPerfect";
import type { PixelPerfectStroke } from "./core/drawing/pixelPerfect";
import type { PixelEdit } from "./core/drawing/pixels";
import { stampShading } from "./core/drawing/shading";
import { drawShape } from "./core/drawing/shapes";
import type { ShapeKind } from "./core/drawing/shapes";
import { resolveAxis } from "./core/drawing/symmetry";
import type { SymmetryOptions } from "./core/drawing/symmetry";
import { marchingAnts } from "./core/selection/marchingAnts";
import { lassoSelection } from "./core/selection/lasso";
import { combineSelections, isSelected, polygonSelection, rectangleSelection } from "./core/selection/mask";
import type { SelectionMode } from "./core/selection/mask";
import { wandSelection } from "./core/selection/wand";
import { rotateFloating, scaleFloating, skewFloating, translateFloating } from "./core/selection/transform";
import type { FloatingSelection, RotationMethod } from "./core/selection/transform";
import { getTileGridLines, getTileWrapCopies } from "./core/tiles/wrap";
import { createAutoTileGuide, resolveAutoTileLayout } from "./core/tiles/autotile";
import { editTilePixelInPlace, floodFillTiles, getTilemapContext, paintTileStamp, pickTileAt, updateTilemapCel } from "./core/tiles/tilemap";
import { paintTerrainBrush } from "./core/tiles/terrainBrush";
import { isLayerEffectivelyLocked, isLayerEffectivelyVisible } from "./core/layers";
import type { PbrFrame } from "./core/pbr/materialOps";
import type { PbrScene } from "./core/pbr/multiLight";
import type { PbrPreview } from "./core/pbr/pbrPreview";
import { formatColor, packRgba, parseColor, unpackRgba } from "./core/palette/color";
import type { OnionSettings } from "./core/timeline/onion";
import type { BrushTintMode, Color, FrameId, LayerId, MaterialChannel, PixelDocument, Pixels, Point, Rect, SelectionMask } from "./core/types";
import type { Viewport } from "./core/workspace";
import type { RightClickAction, ThemeChecker } from "./core/settings";
import { snapBoxToGuides } from "./core/guides";
import type { CanvasGuide, GuidesState } from "./core/guides";
import type { Tool } from "./shortcuts";
import { moveDelta, moveGeometry, movePixels } from "./core/layers/move";
import type { MoveGeometry, MoveOptions } from "./core/layers/move";

const LEFT = 28, TOP = 24;
const LazyMetadataOverlay = lazy(() => import("./components/MetadataOverlay").then(({ MetadataOverlay }) => ({ default: MetadataOverlay })));
export const SCALES = [0.0625, 0.125, 0.25, 0.5, 0.75, ...Array.from({ length: 16 }, (_, i) => i + 1), 20, 24, 32, 40, 48, 64];
const ORIGIN = { x: 0, y: 0 };
const TRANSPARENT = [0, 0, 0, 0] as const;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const isShape = (tool: Tool): tool is ShapeKind => tool === "line" || tool === "rect" || tool === "ellipse";
const isSelectionTool = (tool: Tool) => tool === "select" || tool === "lasso" || tool === "wand";
const hasBrush = (tool: Tool) => ["pencil", "eraser", "dither", "shade", "line", "rect", "ellipse",
  "gradient", "bezier", "stamp", "spray", "jumble"].includes(tool);
const inRect = (p: Point, box: Rect) => p.x >= box.x && p.y >= box.y && p.x < box.x + box.w && p.y < box.y + box.h;

export type BrushSettings = {
  width: number; shape: BrushShape; perfect: boolean; pattern: DitherPattern; dual: boolean;
  shadeMode: "auto" | "ramp"; shadeStrength: number; ramp: string;
  tolerance: number; contiguous: boolean; sampleMerged: boolean;
  shapeMode: "stroke" | "fill" | "strokeAndFill"; polygon: boolean; rotation: RotationMethod; isoLock?: boolean;
  pressure: "off" | "size" | "density"; pressureCurve: PressureCurve;
  gradientKind: "linear" | "radial"; gradientDither: BayerMode | "none"; gradientMidpoint: number;
  curveDegree: 2 | 3;
  sprayRadius: number; sprayDensity: number;
  stampTint: BrushTintMode; stampSpacing: number; stampRandom: boolean;
};

export type PaintTarget = {
  frameId: FrameId; layerId: LayerId | null; celId?: string; pixels: Pixels; alphaLock: boolean; channel?: MaterialChannel;
};
export type StrokeDraft = { target: PaintTarget; pixels: Pixels; previous?: Pixels; dirty?: Rect };
export type FloatingEdit = { target: PaintTarget; image: FloatingSelection; cut: SelectionMask };
export type ViewActions = {
  fit: () => void; scale: (ratio: number) => void; step: (direction: number) => void;
  focus: () => void; settle: () => void; cancel: () => boolean; confirm?: () => boolean;
};

type Props = {
  doc: PixelDocument; frame: number; layer: number; target: PaintTarget | null;
  viewport: Viewport; onViewport: (view: Viewport) => void; onZoom: (zoom: number) => void;
  pixels: Pixels | null; patch?: ArtworkPatch; sample: Pixels; variantId: string | null;
  material: Pixels | null; materialColor: Color | null; lit: Pixels | null; pbr: PbrLightingView | null;
  onPbr: (view: PbrLightingView) => void; valueCheck: boolean;
  tool: Tool; fg: string; bg: string; brush: BrushSettings; grid: boolean; checker: ThemeChecker; space: boolean;
  symmetry: SymmetryOptions; onSymmetry: (next: SymmetryOptions) => void;
  tile: TileLightView;
  frameCache?: import("./core/frameCache").FrameCache | null;
  onion: OnionSettings | null; playing: boolean; selection: SelectionMask; floating: FloatingEdit | null;
  overlay: Pick<MetadataOverlayProps, "visible" | "mode" | "name" | "hold" | "hiddenIds" | "selectedId"
    | "onMetadataChange" | "onSelectAnnotation" | "projectPath" | "motionPath" | "playheadMs">;
  stamp: CapturedCustomBrush | null;
  tiles: TilemapPaletteView; onTiles: (view: TilemapPaletteView) => void;
  move: MoveOptions;
  onBeginMove: (point: Point, menu: Point | null, toggle: boolean) => LayerId[] | undefined;
  onMove: (ids: LayerId[], delta: Point) => void; onMoveError: (error: unknown) => void;
  onDocumentDraft: (doc: PixelDocument | null) => void; onTilePaint: (doc: PixelDocument) => void;
  onText: (point: Point) => void; onError: (error: unknown) => void;
  onPause: () => void; onHover: (p: Point | null) => void; onColor: (color: string, secondary: boolean) => void;
  onSelect: (selection: SelectionMask) => void; onDraft: (draft: StrokeDraft | null) => void;
  onPaint: (target: PaintTarget, pixels: Pixels, dirty?: Rect, color?: string) => void;
  onBeginFloat: () => FloatingEdit | null; onFloat: (edit: FloatingEdit) => void; onDropFloat: () => void;
  onReferencePreview: (draft: (Point & { id: LayerId }) | null) => void;
  onReferenceMove: (layerId: LayerId, x: number, y: number) => void;
  guides?: GuidesState;
  onGuides?: (next: GuidesState) => void;
  rightClickAction?: RightClickAction;
  frameDiff?: Pixels | null;
};

type PaintGesture = {
  kind: "paint"; target: PaintTarget; tool: Tool; origin: Point; last: Point; output: Pixels; color: Color; secondary: boolean;
  options: BrushOptions; perfect?: PixelPerfectStroke; stable: Pixels; visited?: Uint8Array;
  dirty?: Rect; shapeDirty?: Rect; random: () => number; seed: number; path: Point[]; pressure?: number;
};
type CurveEdit = { stroke: PaintGesture; points: Point[] };
type TileGesture = { kind: "tile"; doc: PixelDocument; last: Point; color: Color; erase: boolean };
type LayerDrag = { kind: "layers"; origin: Point; ids: LayerId[]; geometry: MoveGeometry;
  delta: ReturnType<typeof moveDelta>; tick: number };
type Gesture = LayerDrag | { kind: "pan"; origin: Point; pan: Point; zoom: number }
  | { kind: "selection"; origin: Point; points: Point[]; previous: SelectionMask; mode: SelectionMode; lasso: boolean }
  | { kind: "float"; origin: Point; start: FloatingEdit; handle: string }
  | { kind: "axis"; axis: "axisX" | "axisY" | "center"; start: SymmetryOptions }
  | { kind: "guide"; guide: CanvasGuide; start: GuidesState; isNew: boolean }
  | { kind: "light"; index: number; start: PbrLightingView }
  | { kind: "curve"; index: number; start: Point }
  | TileGesture
  | { kind: "reference"; layerId: LayerId; start: Point; origin: Point; current: Point }
  | PaintGesture;
type ActiveGesture = { pointerId: number; gesture: Gesture };

function selectionMode(event: { altKey: boolean; shiftKey: boolean }): SelectionMode {
  if (event.altKey) return event.shiftKey ? "intersect" : "subtract";
  return event.shiftKey ? "add" : "replace";
}

export function usePbrPixels(frame: PbrFrame | null, width: number, height: number, scene: PbrScene | undefined) {
  const enabled = Boolean(frame && scene);
  const [renderer, setRenderer] = useState<{ preview: PbrPreview; width: number; height: number } | null>(null);
  const [lit, setLit] = useState<{ renderer: PbrPreview; pixels: Pixels } | null>(null);
  useEffect(() => {
    if (!enabled || width > 1024 || height > 1024) return;
    let disposed = false;
    let preview: PbrPreview | undefined;
    void import("./core/pbr/pbrPreview").then(({ createPbrPreview }) => {
      if (disposed) return;
      preview = createPbrPreview(width, height);
      setRenderer({ preview, width, height });
    }).catch(() => {});
    return () => {
      disposed = true;
      preview?.dispose();
      setRenderer(null);
    };
  }, [enabled, width, height]);
  useEffect(() => {
    if (!renderer || !frame || !scene || renderer.width !== width || renderer.height !== height) return;
    let pending = true;
    const tick = requestAnimationFrame(() => {
      void renderer.preview.render(frame, scene)
        .then((pixels) => { if (pending) setLit({ renderer: renderer.preview, pixels }); })
        .catch(() => { if (pending) setLit(null); });
    });
    return () => { pending = false; cancelAnimationFrame(tick); };
  }, [renderer, frame, scene, width, height]);
  return enabled && renderer && lit?.renderer === renderer.preview ? lit.pixels : null;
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

function antPath(segments: ReturnType<typeof marchingAnts>, zoom: number) {
  return segments.map(({ from, to }) => "M" + from.x * zoom + " " + from.y * zoom
    + "L" + to.x * zoom + " " + to.y * zoom).join("");
}

function brushPath(doc: PixelDocument, point: Point, brush: BrushOptions, zoom: number) {
  const cells = new Map<string, Point>();
  visitBrushPixels(doc.width, doc.height, [point], brush, (_, x, y) => cells.set(x + "," + y, { x, y }));
  const outline: string[] = [];
  for (const { x, y } of cells.values()) {
    if (!cells.has(x + "," + (y - 1))) outline.push("M" + x * zoom + " " + y * zoom + "h" + zoom);
    if (!cells.has(x + "," + (y + 1))) outline.push("M" + x * zoom + " " + (y + 1) * zoom + "h" + zoom);
    if (!cells.has((x - 1) + "," + y)) outline.push("M" + x * zoom + " " + y * zoom + "v" + zoom);
    if (!cells.has((x + 1) + "," + y)) outline.push("M" + (x + 1) * zoom + " " + y * zoom + "v" + zoom);
  }
  return outline.join("");
}

export const Drawing = forwardRef<ViewActions, Props>(function Drawing(props, handle) {
  const { doc, viewport, tool, brush, fg, bg, selection, floating, tile, symmetry, playing, space } = props;
  const { width, height, tileConfig } = doc;
  const pane = useRef<HTMLDivElement>(null);
  const active = useRef<ActiveGesture | null>(null);
  const pendingDraft = useRef<StrokeDraft | null>(null);
  const lastPreview = useRef<Pixels | undefined>(undefined);
  const curve = useRef<CurveEdit | null>(null);
  const [layerDrag, setLayerDrag] = useState<Pick<LayerDrag, "delta" | "geometry"> | null>(null);
  useEffect(() => () => {
    const current = active.current?.gesture;
    if (current?.kind === "layers") cancelAnimationFrame(current.tick);
  }, []);
  const [curvePoints, setCurvePoints] = useState<Point[]>([]);
  const draftFrame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(draftFrame.current), []);
  const [size, setSize] = useState({ w: 620, h: 380 });
  const [hover, setHover] = useState<Point | null>(null);
  const [handleDrag, setHandleDrag] = useState<"light" | "curve" | "axisX" | "axisY" | "center" | "float" | "guideX" | "guideY" | null>(null);
  const [activeGuideId, setActiveGuideId] = useState<string | null>(null);
  const lastStrokeEnd = useRef<Point | null>(null);
  useEffect(() => { lastStrokeEnd.current = null; }, [props.frame, props.layer, doc.width, doc.height]);
  const [dragging, setDragging] = useState(false);
  const [polyline, setPolyline] = useState<Point[]>([]);
  const polygon = useRef<{ points: Point[]; previous: SelectionMask; mode: SelectionMode } | null>(null);
  const gap = clamp(Math.round(Math.min(size.w - LEFT, size.h - TOP) * 0.11), 22, 64);
  const limit = Math.min((size.w - LEFT - gap) / width, (size.h - TOP - gap) / height);
  const zoom = viewport.zoom ?? (SCALES.filter((ratio) => ratio <= limit).at(-1) ?? SCALES[0]);
  const boardW = width * zoom, boardH = height * zoom;
  const boardX = LEFT + Math.round((size.w - LEFT - boardW) / 2 + viewport.pan.x);
  const boardY = TOP + Math.round((size.h - TOP - boardH) / 2 + viewport.pan.y);
  const materialEditing = Boolean(props.target?.channel);
  const lighting = Boolean(props.pbr?.previewLighting);
  const pixels = lighting ? props.lit ?? props.pixels : materialEditing ? props.material : props.pixels;
  const patch = lighting || materialEditing ? undefined : props.patch;
  const brushMask = useMemo(() => createBrushMask(brush.width, brush.shape), [brush.width, brush.shape]);
  const paintOptions: BrushOptions = { brush: brushMask, selection, symmetry,
    wrapX: tileConfig.wrapX, wrapY: tileConfig.wrapY, alphaLock: props.target?.alphaLock };
  const ants = useMemo(() => marchingAnts(floating ? null : selection), [floating, selection]);
  const tiles = useMemo(() => getTileWrapCopies(width, height, tileConfig, tile.wrapOpacity),
    [width, height, tileConfig, tile.wrapOpacity]);
  const grid = useMemo(() => getTileGridLines(width, height, tileConfig, tile.gridPlacement),
    [width, height, tileConfig, tile.gridPlacement]);
  const iso = useMemo(() => tileConfig.showGrid && tileConfig.gridKind === "isometric"
    ? isoGridLines({ x: 0, y: 0, w: width, h: height }, {
      tileWidth: Math.max(2, Math.round(tileConfig.gridW / 2) * 2),
      origin: { x: tile.gridPlacement.offsetX, y: tile.gridPlacement.offsetY },
    }) : null, [width, height, tileConfig, tile.gridPlacement]);
  const guide = useMemo(() => {
    if (!tile.showGuide || tileConfig.autoTileMode === "none") return null;
    const layout = resolveAutoTileLayout(tileConfig.autoTileMode, width, height, tileConfig.gridW, tileConfig.gridH);
    return layout ? createAutoTileGuide(layout, tileConfig.gridW, tileConfig.gridH) : null;
  }, [width, height, tileConfig, tile.showGuide]);
  const onion = useMemo(() => props.onion && !playing && !materialEditing && !lighting
    ? onionArt(doc, props.frame, props.onion, { variantId: props.variantId }, props.frameCache) : [],
  [doc, props.frame, props.onion, props.variantId, props.frameCache, playing, materialEditing, lighting]);

  useLayoutEffect(() => {
    const element = pane.current!;
    const measure = () => {
      const w = element.clientWidth, h = element.clientHeight;
      setSize((size) => size.w === w && size.h === h ? size : { w, h });
    };
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (tool !== "lasso" || !brush.polygon) {
      polygon.current = null;
      setPolyline([]);
    }
  }, [tool, brush.polygon, props.frame, props.layer, width, height]);

  useLayoutEffect(() => { props.onZoom(zoom); }, [zoom, props.onZoom]);

  function setZoom(ratio: number, anchor = { x: (size.w + LEFT) / 2, y: (size.h + TOP) / 2 }) {
    const baseX = LEFT + (size.w - LEFT - width * ratio) / 2;
    const baseY = TOP + (size.h - TOP - height * ratio) / 2;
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

  useImperativeHandle(handle, () => ({
    fit: () => props.onViewport({ zoom: null, pan: ORIGIN }), scale: setZoom, step,
    focus: () => pane.current?.focus({ preventScroll: true }),
    settle: () => { endGesture(false); closePolygon(); finishCurve(); },
    cancel: () => closePolygon(true) || (active.current ? (endGesture(true), true) : finishCurve(true)),
    confirm: () => closePolygon() || finishCurve(),
  }));

  useEffect(() => {
    const element = pane.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (!event.deltaY || active.current) return;
      const rect = element.getBoundingClientRect();
      step(event.deltaY < 0 ? 1 : -1, { x: event.clientX - rect.x, y: event.clientY - rect.y });
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  });

  const rulerTicks = useMemo(() => {
    const ticks: { value: number; at: number; vertical: boolean; major: boolean }[] = [];
    const major = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512].find((n) => n * zoom >= 34) ?? 512;
    const minor = Math.max(1, major / 2);
    for (const vertical of [false, true]) {
      const extent = vertical ? height : width;
      const origin = vertical ? boardY : boardX;
      const start = vertical ? TOP : LEFT, end = vertical ? size.h : size.w;
      for (let n = 0; n <= extent; n += minor) {
        const at = Math.round(origin + n * zoom);
        if (at < start || at >= end) continue;
        ticks.push({ value: n, at, vertical, major: n % major === 0 });
      }
    }
    return ticks;
  }, [size, zoom, boardX, boardY, width, height]);

  function pointer(event: PointerEvent) {
    const viewport = pane.current!.getBoundingClientRect();
    const at = { x: event.clientX - viewport.x, y: event.clientY - viewport.y };
    const source = { x: (at.x - boardX) / zoom, y: (at.y - boardY) / zoom };
    const point = { x: Math.floor(source.x), y: Math.floor(source.y) };
    const x = resolveAxis(point.x, width, tileConfig.wrapX), y = resolveAxis(point.y, height, tileConfig.wrapY);
    const inWork = at.x >= LEFT && at.y >= TOP;
    const inside = inWork && x === point.x && y === point.y && x >= 0 && y >= 0;
    const unwrapped = (value: number, extent: number, wrap: boolean) => value >= (wrap ? -extent : 0)
      && value < extent * (wrap ? 2 : 1);
    const inTile = inWork && unwrapped(point.x, width, tileConfig.wrapX) && unwrapped(point.y, height, tileConfig.wrapY);
    return { at, source, point, inside, inTile, projected: inTile ? { x, y } : null };
  }

  function capture(event: PointerEvent<HTMLDivElement>, gesture: Gesture) {
    active.current = { pointerId: event.pointerId, gesture };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function shapeEndpoint(origin: Point, end: Point, shift: boolean) {
    if (!shift || tool === "line") return end;
    const dx = end.x - origin.x, dy = end.y - origin.y;
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    return { x: origin.x + size * (dx < 0 ? -1 : 1), y: origin.y + size * (dy < 0 ? -1 : 1) };
  }

  function queuePaint(gesture: PaintGesture, result: PixelEdit, replacing = false) {
    if (result.pixels === gesture.output) return;
    const dirty = replacing ? unionBounds(gesture.shapeDirty, result.dirty) : result.dirty ?? undefined;
    if (replacing) gesture.shapeDirty = result.dirty ?? undefined;
    gesture.dirty = unionBounds(gesture.dirty, dirty);
    gesture.output = result.pixels;
    pendingDraft.current = { target: gesture.target, pixels: result.pixels,
      previous: lastPreview.current ?? gesture.target.pixels, dirty: unionBounds(pendingDraft.current?.dirty, dirty) };
    if (!draftFrame.current) draftFrame.current = requestAnimationFrame(() => {
      draftFrame.current = 0;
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

  function curveControls(start: Point, end: Point) {
    const points = [start];
    for (let i = 1; i < brush.curveDegree; i++) {
      points.push({ x: start.x + (end.x - start.x) * i / brush.curveDegree,
        y: start.y + (end.y - start.y) * i / brush.curveDegree });
    }
    return [...points, end];
  }

  function updateCurve(edit: CurveEdit, points: Point[]) {
    edit.points = points;
    setCurvePoints(points);
    const { stroke } = edit;
    queuePaint(stroke, stampBrush(stroke.target.pixels, width, height, rasterizeBezier(points, true),
      stroke.color, stroke.options), true);
  }

  function finishCurve(cancel = false): boolean {
    const edit = curve.current;
    if (!edit) return false;
    curve.current = null;
    setCurvePoints([]);
    clearDraft();
    if (!cancel && edit.stroke.shapeDirty) {
      props.onPaint(edit.stroke.target, edit.stroke.output, edit.stroke.shapeDirty, formatColor(packRgba(...edit.stroke.color)));
    }
    return true;
  }

  function rampColors(fallback: Color[]): Color[] {
    const colors = brush.ramp.split(/[\s,]+/).filter((value) => /^#?[a-f\d]{6}([a-f\d]{2})?$/i.test(value));
    return colors.length > 1 ? colors.map((value) => unpackRgba(parseColor(value))) : fallback;
  }

  function paint(gesture: PaintGesture, point: Point, shift: boolean, pressure?: number) {
    gesture.pressure = pressure;
    const { color, tool: strokeTool } = gesture;
    const options = pressure !== undefined && brush.pressure === "size"
      ? { ...gesture.options, brush: createBrushMask(pressureToBrushSize(pressure, brush.width, brush.pressureCurve), brush.shape) }
      : gesture.options;
    const background = unpackRgba(parseColor(gesture.secondary ? fg : bg));
    const points = () => rasterLine(gesture.last, point);
    let result: PixelEdit;
    let replacing = false;
    if (isShape(strokeTool)) {
      const isoSnap = strokeTool === "line" && (Boolean(brush.isoLock) || (shift && tileConfig.gridKind === "isometric"));
      const end = isoSnap
        ? (brush.isoLock && !shift ? snapIsoOrAxisEndpoint(gesture.origin, point) : snapIsoLineEndpoint(gesture.origin, point))
        : shapeEndpoint(gesture.origin, point, shift);
      const mode = brush.shapeMode === "strokeAndFill" ? { mode: "strokeAndFill", background } as const : { mode: brush.shapeMode };
      result = drawShape(gesture.target.pixels, width, height, strokeTool, gesture.origin, end,
        { ...options, ...mode, foreground: color, snap: shift && !isoSnap });
      replacing = true;
    } else if (strokeTool === "bezier") {
      const controls = curveControls(gesture.origin, point);
      setCurvePoints(controls);
      result = stampBrush(gesture.target.pixels, width, height, rasterizeBezier(controls), color, options);
      replacing = true;
    } else if (strokeTool === "gradient") {
      result = applyGradient(gesture.target.pixels, width, height, { ...options, start: gesture.origin, end: point,
        kind: brush.gradientKind, midpoint: brush.gradientMidpoint / 100, dither: brush.gradientDither,
        colors: rampColors([color, background]) });
      replacing = true;
    } else if (strokeTool === "stamp" && props.stamp) {
      if (gesture.path.at(-1) !== point) gesture.path.push(point);
      result = stampCustomBrush(gesture.target.pixels, width, height, gesture.path, props.stamp, {
        ...options, foreground: color, tintMode: brush.stampTint, spacing: brush.stampSpacing, seed: gesture.seed,
        randomFlipX: brush.stampRandom, randomFlipY: brush.stampRandom, randomRotate: brush.stampRandom,
      });
      replacing = true;
    } else if (strokeTool === "spray" || strokeTool === "jumble") {
      const density = pressure !== undefined && brush.pressure === "density"
        ? pressureToDitherDensity(pressure, brush.sprayDensity / 100, brush.pressureCurve) : brush.sprayDensity / 100;
      const radius = pressure !== undefined && brush.pressure === "size"
        ? Math.max(2, pressureToBrushSize(pressure, brush.sprayRadius, brush.pressureCurve)) : brush.sprayRadius;
      const scatter = { ...options, random: gesture.random, radius, density };
      result = strokeTool === "spray"
        ? stampSpray(gesture.output, width, height, points(), { ...scatter, foreground: color,
            density: Math.max(0.05, density), ramp: rampColors([]) })
        : stampJumble(gesture.output, width, height, points(), scatter);
    } else if (strokeTool === "dither") {
      const mode = brush.dual ? { mode: "dual", background } as const : { mode: "single" } as const;
      const pattern = pressure !== undefined && brush.pressure === "density" && "kind" in brush.pattern
        && (brush.pattern.kind === "bayer2" || brush.pattern.kind === "bayer4" || brush.pattern.kind === "bayer8")
        ? { kind: brush.pattern.kind, coverage: pressureToDitherDensity(pressure, 1, brush.pressureCurve) } : brush.pattern;
      result = stampDither(gesture.output, width, height, points(), { ...options, ...mode, pattern, foreground: color });
    } else if (strokeTool === "shade") {
      const chosen = brush.ramp.split(/[\s,]+/).filter((entry) => /^#?[a-f\d]{6}([a-f\d]{2})?$/i.test(entry));
      const ramp = chosen.length >= 2 ? chosen : doc.palette.slice().sort((a, b) => {
        const [r, g, blue] = unpackRgba(parseColor(a)), [rr, gg, bb] = unpackRgba(parseColor(b));
        return 2126 * (r - rr) + 7152 * (g - gg) + 722 * (blue - bb);
      });
      const mode = brush.shadeMode === "ramp" ? { mode: "ramp", ramp } as const
        : { mode: "auto", valueStep: brush.shadeStrength / 100, hueStep: brush.shadeStrength } as const;
      const shaded = stampShading(gesture.output, width, height, points(), {
        ...options, ...mode, direction: gesture.secondary ? "darken" : "lighten", visited: gesture.visited,
      });
      gesture.visited = shaded.visited;
      result = shaded;
    } else if (gesture.perfect) {
      const fixed: Point[] = [];
      for (const p of points()) {
        const step = extendPixelPerfectStroke(gesture.perfect, p);
        gesture.perfect = step.stroke;
        fixed.push(...step.fixed);
      }
      const stable = stampBrush(gesture.stable, width, height, fixed, color, options);
      gesture.stable = stable.pixels;
      const pending = gesture.perfect.pending;
      const preview = pending ? stampBrush(gesture.stable, width, height, [pending], color, options) : stable;
      result = { pixels: preview.pixels, dirty: unionBounds(stable.dirty ?? undefined, preview.dirty) ?? null };
      replacing = true;
    } else {
      result = stampBrush(gesture.output, width, height, points(), color, options);
    }
    gesture.last = point;
    queuePaint(gesture, result, replacing);
  }

  function paintTiles(gesture: TileGesture, point: Point) {
    const layerId = doc.layers[props.layer].id;
    const grid = getTilemapContext(gesture.doc, layerId, props.frame);
    if (!grid) return;
    const { tileW, tileH } = grid.tileset;
    const cell = ({ x, y }: Point) => ({ x: Math.floor(x / tileW), y: Math.floor(y / tileH) });
    let next = gesture.doc;
    try {
      if (props.tiles.mode === "pixel") {
        for (const { x, y } of rasterLine(gesture.last, point)) {
          if (isSelected(selection, x, y)) next = editTilePixelInPlace(next, x, y, gesture.color, layerId, props.frame);
        }
      } else {
        const empty = { width: 1, height: 1, cells: new Uint32Array(1) };
        const stamp = gesture.erase ? empty : props.tiles.tilesetId === grid.tileset.id ? props.tiles.stamp : null;
        next = updateTilemapCel(next, (context) => {
          let cells = context.cells;
          for (const { x, y } of rasterLine(cell(gesture.last), cell(point))) {
            const state = { ...context, cells };
            if (props.tiles.mode === "terrain") cells = paintTerrainBrush(state, grid.tileset, x, y, !gesture.erase);
            else if (stamp && tool === "fill") cells = floodFillTiles(state, x, y, stamp.cells[0]);
            else if (stamp) cells = paintTileStamp(state, x, y, stamp);
          }
          return cells;
        }, layerId, props.frame);
      }
      gesture.last = point;
      if (next !== gesture.doc) {
        gesture.doc = next;
        props.onDocumentDraft(next);
      }
    } catch (error) {
      props.onError(error);
      endGesture(true);
    }
  }

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (active.current || ![0, 1, 2].includes(event.button)) return;
    const modifier = (event.target as Element).closest<HTMLElement>("[data-canvas-handle]")?.dataset.canvasHandle;
    const { at, source, point, inside, inTile, projected } = pointer(event);
    if (event.button === 1 || (event.button === 0 && (space || tool === "hand"))) {
      event.preventDefault();
      pane.current!.focus({ preventScroll: true });
      capture(event, { kind: "pan", origin: at, pan: viewport.pan, zoom });
      setDragging(true);
      return;
    }
    if (tool === "metadata" && !modifier && (event.target as Element).closest("svg[aria-label]")) return;
    event.preventDefault();
    pane.current!.focus({ preventScroll: true });
    if (event.button === 0 && props.guides && props.onGuides && !props.guides.locked) {
      if (modifier?.startsWith("guide:")) {
        const gid = modifier.slice(6);
        const found = props.guides.items.find((item) => item.id === gid);
        if (found) {
          capture(event, { kind: "guide", guide: found, start: props.guides, isNew: false });
          setHandleDrag(found.axis === "x" ? "guideX" : "guideY");
          setActiveGuideId(found.id);
          setHover(null);
          return;
        }
      }
      if ((at.y < TOP && at.x >= LEFT) || (at.x < LEFT && at.y >= TOP)) {
        const axis: "x" | "y" = at.x < LEFT ? "x" : "y";
        const initialPos = Math.round(clamp(axis === "x" ? source.x : source.y, 0, axis === "x" ? width : height));
        const created: CanvasGuide = { id: `guide_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, axis, pos: initialPos };
        const nextGuides: GuidesState = { ...props.guides, visible: true, items: [...props.guides.items, created] };
        props.onGuides(nextGuides);
        capture(event, { kind: "guide", guide: created, start: props.guides, isNew: true });
        setHandleDrag(axis === "x" ? "guideX" : "guideY");
        setActiveGuideId(created.id);
        setHover(null);
        return;
      }
    }
    if (event.button === 0 && (modifier === "axisX" || modifier === "axisY" || modifier === "center")) {
      capture(event, { kind: "axis", axis: modifier, start: symmetry });
      setHandleDrag(modifier);
      setHover(null);
      return;
    }
    if (event.button === 0 && modifier?.startsWith("light:") && props.pbr) {
      capture(event, { kind: "light", start: props.pbr, index: Number(modifier.slice(6)) });
      setHandleDrag("light");
      setHover(null);
      return;
    }
    if (curve.current) {
      if (event.button === 0 && modifier?.startsWith("curve:")) {
        const index = Number(modifier.slice(6));
        capture(event, { kind: "curve", index, start: curve.current.points[index] });
        setHandleDrag("curve");
        setHover(null);
      } else finishCurve(event.button === 2);
      return;
    }
    if (floating && event.button === 0) {
      if (modifier || inRect(source, floating.image.bounds)) {
        capture(event, { kind: "float", origin: source, start: floating, handle: modifier ?? "move" });
        setHandleDrag("float");
        setHover(null);
      } else {
        props.onDropFloat();
      }
      return;
    }
    if (!inTile) return;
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
    const rightAction = props.rightClickAction ?? "bg";
    const selecting = isSelectionTool(tool);
    const layer = doc.layers[props.layer];
    if (secondary && rightAction === "picker" && projected && !selecting) {
      const sourcePixels = materialEditing && props.material ? props.material : props.sample;
      const index = projected.y * width + projected.x;
      props.onColor(formatColor(packRgba(...readColor(sourcePixels, index))), false);
      return;
    }
    if (!materialEditing && layer?.kind === "tilemap" && !selecting && tool !== "metadata" && projected
      && !(props.tiles.mode === "pixel" && (tool === "picker" || event.altKey))) {
      if (isLayerEffectivelyLocked(doc.layers, props.layer) || !isLayerEffectivelyVisible(doc.layers, props.layer)) return;
      const grid = getTilemapContext(doc, layer.id, props.frame);
      if (!grid) return;
      if (tool === "picker" || event.altKey) {
        const raw = pickTileAt(grid, Math.floor(projected.x / grid.tileset.tileW), Math.floor(projected.y / grid.tileset.tileH));
        if (raw) props.onTiles({ ...props.tiles, tilesetId: grid.tileset.id, stamp: { width: 1, height: 1, cells: Uint32Array.of(raw) } });
      } else {
        const erase = tool === "eraser" || secondary && props.tiles.mode !== "pixel";
        const color = erase ? TRANSPARENT : unpackRgba(parseColor(secondary ? bg : fg));
        const gesture: TileGesture = { kind: "tile", doc, last: projected, erase, color };
        capture(event, gesture);
        paintTiles(gesture, projected);
      }
      return;
    }
    if ((tool === "picker" || (event.altKey && !selecting)) && projected) {
      const sourcePixels = materialEditing && props.material ? props.material : props.sample;
      const index = projected.y * width + projected.x;
      props.onColor(formatColor(packRgba(...readColor(sourcePixels, index))), secondary);
      return;
    }
    if (selecting) {
      if (!inside || secondary) {
        if (tool === "lasso" && brush.polygon) closePolygon(secondary);
        return;
      }
      const mode = selectionMode(event);
      if (mode === "replace" && !polygon.current && selection && isSelected(selection, point.x, point.y)) {
        const edit = props.onBeginFloat();
        if (edit) {
          capture(event, { kind: "float", origin: source, start: edit, handle: "move" });
          return;
        }
      }
      if (tool === "wand") {
        const incoming = wandSelection(props.target?.pixels ?? props.sample, width, height, point, {
          tolerance: brush.tolerance, contiguous: brush.contiguous, sampleMerged: brush.sampleMerged, mergedPixels: props.sample,
        });
        props.onSelect(combineSelections(selection, incoming, mode));
      } else if (tool === "lasso" && brush.polygon) {
        const state = polygon.current ?? { points: [], previous: selection, mode };
        const first = state.points[0];
        if (first && state.points.length >= 3 && (event.detail > 1
          || Math.hypot(source.x - first.x, source.y - first.y) * zoom <= 8)) {
          closePolygon();
        } else {
          state.points.push({ x: point.x + 0.5, y: point.y + 0.5 });
          polygon.current = state;
          setPolyline(state.points.slice());
        }
      } else {
        const lasso = tool === "lasso";
        capture(event, { kind: "selection", origin: point, points: [{ x: point.x + 0.5, y: point.y + 0.5 }],
          previous: selection, mode, lasso });
        if (!lasso) props.onSelect(combineSelections(selection, rectangleSelection(rectBetween(point, point), width, height), mode));
      }
      return;
    }
    if (!materialEditing && !props.target && layer?.refImage && !layer.locked && layer.visible && event.button === 0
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
    const effectiveTool: Tool = secondary && rightAction === "eraser" && hasBrush(tool) ? "eraser" : tool;
    if (effectiveTool === "stamp" && !props.stamp) return;
    if (!target || effectiveTool === "metadata" || (effectiveTool === "eraser" && target.alphaLock) || (effectiveTool !== "fill" && !hasBrush(effectiveTool))) return;
    const color = effectiveTool === "eraser" ? TRANSPARENT
      : props.materialColor ?? unpackRgba(parseColor(secondary ? bg : fg));
    if (effectiveTool === "fill") {
      const result = floodFill(target.pixels, width, height, point, color, {
        ...paintOptions, tolerance: brush.tolerance, contiguous: brush.contiguous,
        sampleMerged: !materialEditing && brush.sampleMerged, mergedPixels: props.sample,
      });
      if (result.dirty) props.onPaint(target, result.pixels, result.dirty, formatColor(packRgba(...color)));
      return;
    }
    const seed = (point.x * 16381 + point.y * 733 + props.frame) >>> 0;
    const pressure = event.pointerType === "pen" ? event.pressure : undefined;
    const chainFrom = (effectiveTool === "pencil" || effectiveTool === "eraser") && event.shiftKey && lastStrokeEnd.current
      ? lastStrokeEnd.current
      : point;
    const gesture: PaintGesture = { kind: "paint", target, tool: effectiveTool, origin: chainFrom, last: chainFrom, output: target.pixels, color,
      secondary, options: paintOptions, stable: target.pixels, seed, random: createSeededRandom(seed), path: [],
      perfect: (effectiveTool === "pencil" || effectiveTool === "eraser") && brush.perfect && brush.width === 1 && pressure === undefined && chainFrom === point
        ? startPixelPerfectStroke() : undefined };
    capture(event, gesture);
    paint(gesture, point, event.shiftKey && chainFrom === point, pressure);
  }

  function change(event: PointerEvent<HTMLDivElement>) {
    const { at, source, point, projected } = pointer(event);
    const activeKind = active.current?.gesture.kind;
    const onHandle = Boolean((event.target as Element).closest("[data-canvas-handle]"));
    const hideBrush = onHandle || activeKind === "light" || activeKind === "axis" || activeKind === "guide" || activeKind === "curve" || activeKind === "float" || activeKind === "pan";
    if (hideBrush) {
      setHover((last) => last === null ? last : null);
    } else {
      setHover((last) => last?.x === projected?.x && last?.y === projected?.y ? last : projected);
    }
    props.onHover(projected);
    if (active.current?.pointerId !== event.pointerId) return;
    const current = active.current.gesture;
    switch (current.kind) {
      case "layers": {
        const delta = moveDelta(current.geometry, { x: point.x - current.origin.x, y: point.y - current.origin.y },
          props.move.snap && !event.altKey ? Math.min(4, 5 / zoom) : 0, event.shiftKey);
        if (delta.x === current.delta.x && delta.y === current.delta.y && delta.guideX === current.delta.guideX
          && delta.guideY === current.delta.guideY) break;
        current.delta = delta;
        if (!current.tick) current.tick = requestAnimationFrame(() => {
          current.tick = 0;
          setLayerDrag({ geometry: current.geometry, delta: current.delta });
          try {
            // Preview just the displayed frame, even when moving the entire animation.
            const frame = doc.frames[props.frame];
            const base = { ...doc, activeFrame: 0, frames: [frame] };
            const preview = movePixels(base, current.ids, [frame.id], current.delta);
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
        break;
      }
      case "pan":
        props.onViewport({ zoom: current.zoom, pan: { x: current.pan.x + at.x - current.origin.x, y: current.pan.y + at.y - current.origin.y } });
        break;
      case "selection": {
        const end = { x: clamp(point.x, 0, width - 1), y: clamp(point.y, 0, height - 1) };
        const last = current.points.at(-1)!;
        if (current.lasso && (last.x !== end.x + 0.5 || last.y !== end.y + 0.5)) {
          current.points.push({ x: end.x + 0.5, y: end.y + 0.5 });
          setPolyline(current.points.slice());
        }
        const incoming = current.lasso ? lassoSelection(current.points, width, height)
          : rectangleSelection(rectBetween(current.origin, end), width, height);
        if (!current.lasso || current.points.length > 2) props.onSelect(combineSelections(current.previous, incoming, current.mode));
        break;
      }
      case "float": {
        const { image } = current.start;
        let dx = Math.round(source.x - current.origin.x), dy = Math.round(source.y - current.origin.y);
        if (current.handle === "move") {
          if (props.guides?.visible && props.guides.snap && props.guides.items.length > 0 && !event.altKey) {
            const snappedX = snapBoxToGuides(image.bounds.x + dx, image.bounds.w, props.guides.items, "x", 1);
            const snappedY = snapBoxToGuides(image.bounds.y + dy, image.bounds.h, props.guides.items, "y", 1);
            dx = snappedX - image.bounds.x;
            dy = snappedY - image.bounds.y;
          }
          props.onFloat({ ...current.start, image: translateFloating(image, dx, dy) });
        }
        else if (current.handle === "rotate") {
          const angle = (p: Point) => Math.atan2(p.y - image.pivot.y, p.x - image.pivot.x) * 180 / Math.PI;
          const delta = angle(source) - angle(current.origin);
          const degrees = Math.round(delta / (event.shiftKey ? 15 : 1)) * (event.shiftKey ? 15 : 1);
          props.onFloat({ ...current.start, image: rotateFloating(image, degrees, brush.rotation) });
        } else if (current.handle.startsWith("shear-")) {
          const horizontal = current.handle.endsWith("n") || current.handle.endsWith("s");
          if (event.ctrlKey || event.metaKey) props.onFloat({ ...current.start, image: skewFloating(image,
            horizontal ? clamp(dx / Math.max(1, image.bounds.h / 2), -4, 4) * (current.handle.endsWith("n") ? -1 : 1) : 0,
            horizontal ? 0 : clamp(dy / Math.max(1, image.bounds.w / 2), -4, 4) * (current.handle.endsWith("w") ? -1 : 1), brush.rotation) });
        } else {
          const b = image.bounds;
          const left = current.handle.includes("w"), top = current.handle.includes("n");
          const w = clamp(b.w + (left ? -dx : dx), 1, 1024), h = clamp(b.h + (top ? -dy : dy), 1, 1024);
          props.onFloat({ ...current.start, image: scaleFloating(image, { x: left ? b.x + b.w - w : b.x,
            y: top ? b.y + b.h - h : b.y, w, h }) });
        }
        break;
      }
      case "guide": {
        if (!props.guides || !props.onGuides) break;
        const raw = current.guide.axis === "x" ? Math.round(source.x) : Math.round(source.y);
        const max = current.guide.axis === "x" ? width : height;
        const insideRange = raw >= 0 && raw <= max;
        const nextItems = insideRange
          ? props.guides.items.some((g) => g.id === current.guide.id)
            ? props.guides.items.map((g) => (g.id === current.guide.id ? { ...g, pos: raw } : g))
            : [...props.guides.items, { ...current.guide, pos: raw }]
          : props.guides.items.filter((g) => g.id !== current.guide.id);
        props.onGuides({ ...props.guides, items: nextItems });
        break;
      }
      case "axis": {
        if (current.axis === "center") props.onSymmetry({ ...symmetry, center: {
          x: Math.round(clamp(source.x - 0.5, 0, width - 1) * 2) / 2, y: Math.round(clamp(source.y - 0.5, 0, height - 1) * 2) / 2,
        } });
        else {
          const x = current.axis === "axisX";
          props.onSymmetry({ ...symmetry, [current.axis]: Math.round(clamp(x ? source.x : source.y, 0, x ? width : height) * 2) / 2 });
        }
        break;
      }
      case "light": {
        const { scene } = current.start;
        if (current.index < 0 && scene.directional) {
          const dx = (source.x - width / 2) / Math.max(1, width / 2), dy = (source.y - height / 2) / Math.max(1, height / 2);
          const azimuth = (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360;
          const elevation = 90 - Math.min(1, Math.hypot(dx, dy)) * 85;
          props.onPbr({ ...current.start, preset: "", scene: { ...scene, directional: { ...scene.directional, azimuth, elevation } } });
        } else props.onPbr({ ...current.start, preset: "", scene: { ...scene, points: scene.points?.map((point, i) =>
          current.index === i ? { ...point, lx: clamp(source.x, 0, width), ly: clamp(source.y, 0, height) } : point) } });
        break;
      }
      case "curve":
        if (curve.current) updateCurve(curve.current, curve.current.points.map((old, i) => current.index === i
          ? { x: clamp(point.x, 0, width - 1), y: clamp(point.y, 0, height - 1) } : old));
        break;
      case "tile":
        if (projected && (current.last.x !== projected.x || current.last.y !== projected.y)) paintTiles(current, projected);
        break;
      case "reference":
        current.current = { x: current.start.x + source.x - current.origin.x, y: current.start.y + source.y - current.origin.y };
        props.onReferencePreview({ id: current.layerId, ...current.current });
        break;
      case "paint": {
        const end = { x: clamp(point.x, -width, width * 2 - 1), y: clamp(point.y, -height, height * 2 - 1) };
        const pressure = event.pointerType === "pen" ? event.type === "pointerup" ? current.pressure : event.pressure : undefined;
        if (current.last.x !== end.x || current.last.y !== end.y || isShape(current.tool)
          || (pressure !== undefined && brush.pressure !== "off")) paint(current, end, event.shiftKey, pressure);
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
    setDragging(false);
    setHandleDrag(null);
    setActiveGuideId(null);
    if (gesture.kind === "paint") {
      if (!cancel && (gesture.tool === "pencil" || gesture.tool === "eraser")) {
        lastStrokeEnd.current = gesture.last;
      }
      if (gesture.tool === "bezier" && !cancel) {
        const points = curveControls(gesture.origin, gesture.last);
        curve.current = { stroke: gesture, points };
        setCurvePoints(points);
      } else {
        setCurvePoints([]);
        clearDraft();
        if (!cancel && gesture.dirty) props.onPaint(gesture.target, gesture.output, gesture.dirty,
          gesture.color[3] && gesture.tool !== "jumble" && gesture.tool !== "shade" ? formatColor(packRgba(...gesture.color)) : undefined);
      }
    } else if (gesture.kind === "layers") {
      cancelAnimationFrame(gesture.tick);
      setLayerDrag(null);
      props.onDocumentDraft(null);
      if (!cancel) props.onMove(gesture.ids, gesture.delta);
    } else if (gesture.kind === "tile") {
      props.onDocumentDraft(null);
      if (!cancel && gesture.doc !== doc) props.onTilePaint(gesture.doc);
    } else if (gesture.kind === "selection") {
      setPolyline([]);
      if (cancel) props.onSelect(gesture.previous);
    } else if (gesture.kind === "reference") {
      props.onReferencePreview(null);
      if (!cancel && (gesture.current.x !== gesture.start.x || gesture.current.y !== gesture.start.y)) {
        props.onReferenceMove(gesture.layerId, gesture.current.x, gesture.current.y);
      }
    } else if (cancel) {
      if (gesture.kind === "float") props.onFloat(gesture.start);
      if (gesture.kind === "axis") props.onSymmetry(gesture.start);
      if (gesture.kind === "guide" && props.onGuides) props.onGuides(gesture.start);
      if (gesture.kind === "light") props.onPbr(gesture.start);
      if (gesture.kind === "curve" && curve.current) updateCurve(curve.current,
        curve.current.points.map((point, i) => i === gesture.index ? gesture.start : point));
    }
  }

  function finish(event: PointerEvent<HTMLDivElement>, cancel: boolean) {
    if (event.pointerId !== active.current?.pointerId) return;
    if (!cancel) change(event);
    endGesture(cancel);
  }

  const clippingMove = layerDrag && (
    (!tileConfig.wrapX && (layerDrag.geometry.bounds.x + layerDrag.delta.x < 0 ||
      layerDrag.geometry.bounds.x + layerDrag.geometry.bounds.w + layerDrag.delta.x > width)) ||
    (!tileConfig.wrapY && (layerDrag.geometry.bounds.y + layerDrag.delta.y < 0 ||
      layerDrag.geometry.bounds.y + layerDrag.geometry.bounds.h + layerDrag.delta.y > height)));
  const checker = "checker-" + props.checker;
  const paintOutline = hover && props.target && hasBrush(tool) && !floating && !space && !playing && !dragging && !handleDrag
    ? brushPath(doc, hover, paintOptions, zoom) : "";
  const cursor = dragging || handleDrag === "light" || handleDrag === "curve" || handleDrag === "center"
    ? "grabbing"
    : handleDrag === "axisX" || handleDrag === "guideX"
      ? "ew-resize"
      : handleDrag === "axisY" || handleDrag === "guideY"
        ? "ns-resize"
        : handleDrag === "float" || floating || tool === "move" && !space
          ? "move"
          : space || tool === "hand" ? "grab" : "crosshair";
  const floatBox = floating?.image.bounds;
  const floatStyle = floatBox ? { left: floatBox.x * zoom, top: floatBox.y * zoom,
    width: floatBox.w * zoom, height: floatBox.h * zoom } : undefined;
  const clippedFloat = floatBox && outsideArtwork(floatBox, width, height, zoom);
  const onionCanvases = (layer: "below" | "above") => onion.filter((frame) => frame.placement === layer).map((frame) =>
    <Artwork key={frame.side + frame.distance} pixels={frame.pixels} width={width} height={height}
      tint={frame.tint} style={{ opacity: frame.opacity }} />);
  const center = { x: (symmetry.center?.x ?? (width - 1) / 2) + 0.5, y: (symmetry.center?.y ?? (height - 1) / 2) + 0.5 };
  const radial = symmetry.mode === "radial" ? Array.from({ length: symmetry.segments ?? 4 }, (_, i) => {
    const angle = i / (symmetry.segments ?? 4) * Math.PI * 2;
    const length = Math.hypot(width, height);
    return "M" + center.x * zoom + " " + center.y * zoom + "l" + Math.cos(angle) * length * zoom + " " + Math.sin(angle) * length * zoom;
  }).join("") : "";
  const scene = props.pbr?.scene;
  const directional = scene?.directional;
  const directionAngle = (directional?.azimuth ?? 0) * Math.PI / 180;
  const directionDist = (90 - (directional?.elevation ?? 45)) / 85;
  const lightMarkers = scene?.points?.map((point, i) => ({ ...point, i })) ?? [];
  const markers = directional ? [{ i: -1, color: directional.color, lx: width * (1 + Math.cos(directionAngle) * directionDist) / 2,
    ly: height * (1 + Math.sin(directionAngle) * directionDist) / 2 }, ...lightMarkers] : lightMarkers;
  const artClass = props.valueCheck ? "value-check-art" : undefined;
  const sx = hover && Math.round(boardX + (hover.x + 0.5) * zoom);
  const sy = hover && Math.round(boardY + (hover.y + 0.5) * zoom);
  return <div ref={pane} className={"canvas-viewport" + (props.valueCheck ? " value-check" : "")}
    tabIndex={0} aria-label={label("精灵画布", "Sprite canvas")} style={{ cursor }}
    onContextMenu={(event) => event.preventDefault()} onPointerDown={begin} onPointerMove={change}
    onPointerUp={(event) => finish(event, false)} onPointerCancel={(event) => finish(event, true)}
    onLostPointerCapture={(event) => finish(event, true)}
    onDoubleClick={() => closePolygon()} onPointerLeave={() => { setHover(null); props.onHover(null); }}>
    {layerDrag && <output className="layer-move-delta mono">ΔX {layerDrag.delta.x} · ΔY {layerDrag.delta.y} px
      {clippingMove && <strong> · {label("超出画布将裁切", "Outside pixels will be cropped")}</strong>}</output>}
    <div className="canvas-workarea">
      {tiles.map(({ x, y, opacity }) => <div key={x + ":" + y} className={"wrap-copy checker " + checker}
        style={{ left: boardX - LEFT + x * zoom, top: boardY - TOP + y * zoom, width: boardW, height: boardH, opacity }}>
        <Artwork pixels={pixels} width={width} height={height} className={artClass} patch={patch} />
      </div>)}
      <div className={"sprite-board checker " + checker} style={{
        left: boardX - LEFT, top: boardY - TOP, width: boardW, height: boardH, "--tile": Math.max(4, zoom * 4) + "px",
      } as CSSProperties}>
        <div className="board-content">
          {onionCanvases("below")}
          {!lighting && props.target?.channel === "emission" &&
            <Artwork pixels={props.sample} width={width} height={height} style={{ filter: "brightness(.32)" }} />}
          <Artwork pixels={pixels} width={width} height={height} className={artClass} patch={patch}
            label={label("当前帧合成", "Current frame composite")} />
          {onionCanvases("above")}
          {props.frameDiff && !playing && !materialEditing && !lighting && (
            <Artwork pixels={props.frameDiff} width={width} height={height} />
          )}
          {guide && <Artwork pixels={guide.pixels} width={width} height={height} style={{ opacity: 0.66 }} />}
          {props.grid && zoom >= 4 && <div className="pixel-grid" style={{ "--pixel": zoom + "px" } as CSSProperties} />}
          <svg className="board-vectors" width={boardW} height={boardH} aria-hidden>
            {layerDrag && <g className="layer-move-outline">
              <rect x={(layerDrag.geometry.bounds.x + layerDrag.delta.x) * zoom}
                y={(layerDrag.geometry.bounds.y + layerDrag.delta.y) * zoom}
                width={layerDrag.geometry.bounds.w * zoom} height={layerDrag.geometry.bounds.h * zoom} />
              {layerDrag.delta.guideX != null && <line x1={layerDrag.delta.guideX * zoom} x2={layerDrag.delta.guideX * zoom} y1="0" y2={boardH} />}
              {layerDrag.delta.guideY != null && <line x1="0" x2={boardW} y1={layerDrag.delta.guideY * zoom} y2={layerDrag.delta.guideY * zoom} />}
            </g>}
            <path className="tile-lines" d={iso ? iso.map(({ start, end }) =>
              "M" + start.x * zoom + " " + start.y * zoom + "L" + end.x * zoom + " " + end.y * zoom).join("")
              : grid.x.map((x) => "M" + x * zoom + " 0v" + boardH).join("")
                + grid.y.map((y) => "M0 " + y * zoom + "h" + boardW).join("")} />
            {radial && <path className="radial-lines" d={radial} />}
            {ants.length > 0 && <g><path className="ants-base" d={antPath(ants, zoom)} /><path className="ants-light" d={antPath(ants, zoom)} /></g>}
            {paintOutline && <g><path className="brush-base" d={paintOutline} /><path className="brush-light" d={paintOutline} /></g>}
            {polyline.length > 1 && <polyline className="lasso-path" points={polyline.map((p) => p.x * zoom + "," + p.y * zoom).join(" ")} />}
            {curvePoints.length > 1 && <polyline className="curve-guide"
              points={curvePoints.map(({ x, y }) => (x + 0.5) * zoom + "," + (y + 0.5) * zoom).join(" ")} />}
          </svg>
        </div>
        {(tool === "metadata" || props.overlay.visible || props.overlay.motionPath || doc.metadata.socketAttachments?.length) &&
          <Suspense fallback={null}><LazyMetadataOverlay {...props.overlay} metadata={doc.metadata} width={width} height={height}
            zoom={zoom} frameIndex={props.frame} frameCount={doc.frames.length} active={tool === "metadata" && !space && !floating} /></Suspense>}
        {(symmetry.mode === "horizontal" || symmetry.mode === "both") &&
          <button type="button" className="symmetry-axis axis-x" data-canvas-handle="axisX" title={label("拖动水平对称轴", "Drag horizontal symmetry axis")}
            aria-label={label("水平对称轴", "Horizontal symmetry axis")} tabIndex={-1} style={{ left: (symmetry.axisX ?? width / 2) * zoom }} />}
        {(symmetry.mode === "vertical" || symmetry.mode === "both") &&
          <button type="button" className="symmetry-axis axis-y" data-canvas-handle="axisY" title={label("拖动垂直对称轴", "Drag vertical symmetry axis")}
            aria-label={label("垂直对称轴", "Vertical symmetry axis")} tabIndex={-1} style={{ top: (symmetry.axisY ?? height / 2) * zoom }} />}
        {props.guides?.visible && props.guides.items.map((item) => (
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
        {floating && clippedFloat && <Artwork className="floating-overflow" style={clippedFloat}
          width={floating.image.bounds.w} height={floating.image.bounds.h} pixels={floating.image.pixels} />}
        {floatStyle && <div className="floating-frame" style={floatStyle} data-canvas-handle="move">
          {["nw", "ne", "sw", "se", "rotate", "shear-n", "shear-s", "shear-w", "shear-e"].map((corner) =>
            <button key={corner} type="button" className={"transform-handle " + corner} data-canvas-handle={corner}
              aria-label={corner === "rotate" ? label("自由旋转手柄", "Free rotate handle") : label("缩放手柄 ", "Transform handle ") + corner} tabIndex={-1} />)}
        </div>}
      </div>
    </div>
    <svg className="rulers" width={size.w} height={size.h} aria-hidden>
      <path className="ruler-background" d={"M0 0H" + size.w + "V" + TOP + "H" + LEFT + "V" + size.h + "H0Z"} />
      <path className="ruler-border" d={"M" + size.w + " " + (TOP - 0.5) + "H" + (LEFT - 0.5) + "V" + size.h} />
      {rulerTicks.map(({ value, major, at, vertical }) => <g key={(vertical ? "y" : "x") + value} className={major ? "ruler-major" : "ruler-minor"}>
        <path d={vertical ? "M" + (LEFT - (major ? 6 : 4)) + " " + at + "H" + (LEFT - 1)
          : "M" + at + " " + (TOP - (major ? 6 : 4)) + "V" + (TOP - 1)} />
        {major && <text x={vertical ? LEFT - 8 : at + 3} y={vertical ? at : 10} textAnchor={vertical ? "end" : "start"}
          dominantBaseline="central">{value}</text>}
      </g>)}
      {sx !== null && sx >= LEFT && <path className="ruler-pointer" d={"M" + sx + " " + (TOP - 5) + "v4"} />}
      {sy !== null && sy >= TOP && <path className="ruler-pointer" d={"M" + (LEFT - 5) + " " + sy + "h4"} />}
    </svg>
  </div>;
});
