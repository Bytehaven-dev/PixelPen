import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ArrowDown, ArrowLeftRight, ArrowUp, Blend, ChevronDown, ChevronRight, Circle, Crosshair, Ellipsis, Eraser,
  Eye, EyeOff, Focus, Folder, FolderOpen, Grid2X2, Hand, ImagePlus, Layers, Link2, Lock, LockOpen, Minus,
  PaintBucket, Palette, Pause, Pencil, Pipette, Play, Plus, RotateCw, Scan, Slash, Square, WandSparkles,
  FlipHorizontal2, Grip, Lasso, SlidersHorizontal, Image, Sparkles, Grid3X3, CornerDownRight, Shirt,
} from "lucide-react";
import { Artwork, decodeLocalImage, downloadBlob, downloadPng } from "./Artwork";
import type { BrushSettings, ViewActions } from "./Drawing";
import { SCALES } from "./Drawing";
import { familyModes, toolFamily, toolName, TOOLS } from "./shortcuts";
import type { ShortcutId, Tool, ToolFamily } from "./shortcuts";
import { IconButton, label, usePointerSort } from "./ui";
import type { MenuItem, OpenMenu } from "./ui";
import type { AnnotationMode } from "./components/MetadataOverlay";
import type { EnginePanelProps } from "./components/EnginePanel";
import type { ColorPickerTarget } from "./components/InlineColorPicker";
import type { PaperDollChange } from "./components/PaperDollPanel";
import { t } from "./core/i18n";
import type { Locale } from "./core/settings";
import { compositeFrame } from "./core/compositor";
import { createPlaybackPlan, startPlayback } from "./core/timeline/playback";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { parseColor, formatColor } from "./core/palette/color";
import { createPaletteStrip, parseGpl, parseHex, parsePaletteStrip, parsePal, serializeGpl, serializeHex, serializePal } from "./core/palette/formats";
import { addPaletteColor, extractPalette, removePaletteColor, removeUnusedColors, reorderPaletteColor, sortPalette } from "./core/palette/ops";
import { removePaletteVariant } from "./core/palette/swap";
import {
  addGroup, addLayer, duplicateLayer, flattenAll, groupLayersByParent, isLayerEffectivelyVisible, mergeDown, mergeVisible,
  placeReferenceLayer, removeLayer, reorderLayer, setGroupMode, toggleClippingMask, updateLayer, updateReferenceLayer,
} from "./core/layers";
import type { LayerPlacement } from "./core/layers";
import type { BlendMode, Layer, LayerId, PixelDocument, Pixels, SelectionMask } from "./core/types";
import { MAX_LAYERS } from "./core/types";

const icons = {
  pencil: Pencil, eraser: Eraser, dither: Grip, shade: Blend, fill: PaintBucket, picker: Pipette,
  line: Slash, rect: Square, ellipse: Circle, select: Scan, lasso: Lasso, wand: WandSparkles, hand: Hand, metadata: Crosshair,
};
const LazyEngine = lazy(() => import("./components/EnginePanel").then(({ EnginePanel }) => ({ default: EnginePanel })));
const LazyPaperDoll = lazy(() => import("./components/PaperDollPanel"));
const LazyInlineColorPicker = lazy(() => import("./components/InlineColorPicker"));
const brushTools: Tool[] = ["pencil", "eraser", "dither", "shade", "line", "rect", "ellipse", "bezier"];
const annotationNames: Record<AnnotationMode, readonly [string, string]> = {
  pivot: ["锚点", "Pivot"], slice9: ["九宫格", "Nine-slice"], hitbox: ["攻击框", "Hitbox"], hurtbox: ["受击框", "Hurtbox"],
  collider: ["碰撞框", "Collider"], trigger: ["触发区", "Trigger"], socket: ["挂点", "Socket"],
};

export function ToolRail({ tool, fg, bg, select, color, swap, disabled, shortcut }: {
  tool: Tool; fg: string; bg: string; select: (tool: Tool) => void; color: (secondary: boolean) => void; swap: () => void; disabled: boolean;
  shortcut: (id: ShortcutId) => string;
}) {
  return <aside className="rail" aria-label={label("绘制工具", "Drawing tools")}>
    <div className="rail-tools">{(Object.keys(TOOLS) as ToolFamily[]).map((name) =>
      <IconButton key={name} icon={icons[name]} className={"tool" + (familyModes(name).length > 1 ? " tool-family" : "")}
        title={[toolName(name), shortcut("tool." + name as ShortcutId)].filter(Boolean).join(" · ")}
        active={toolFamily(tool) === name} click={() => select(name)} disabled={disabled} />)}</div>
    <div className="rail-colors">
      <div className="color-pair">
        <button className="back checker checker-dark" type="button" aria-label={label("编辑背景色", "Edit background color")}
          title={label("背景色 ", "Background ") + bg} onClick={() => color(true)}>
          <span style={{ backgroundColor: bg }} /></button>
        <button className="front checker checker-dark" type="button" aria-label={label("编辑前景色", "Edit foreground color")}
          title={label("前景色 ", "Foreground ") + fg} onClick={() => color(false)}>
          <span style={{ backgroundColor: fg }} /></button>
      </div>
      <IconButton icon={ArrowLeftRight} title={[label("交换前背景色", "Swap colors"), shortcut("swap")].filter(Boolean).join(" · ")} click={swap} />
    </div>
  </aside>;
}

type ControlsProps = {
  tool: Tool; brush: BrushSettings; changeBrush: (patch: Partial<BrushSettings>) => void;
  customPattern: () => void; editRamp: () => void; selection: SelectionMask; floating: boolean;
  transform: (op: "start" | "cw" | "ccw" | "x" | "y" | "apply" | "cancel") => void;
  mode: AnnotationMode; annotationName: string; hold: boolean; onMode: (mode: AnnotationMode) => void;
  onName: (name: string) => void; onHold: (hold: boolean) => void;
  zoom: number; view: ViewActions | null; showMenu: OpenMenu;
  onTool: (tool: Tool) => void; onManageBrushes: () => void; onCaptureBrush: () => void;
  onText: () => void; hasStamp: boolean; shortcut: (id: ShortcutId) => string;
};

function ToolNumber({ label, value, min, max, change }: {
  label: string; value: number; min: number; max: number; change: (value: number) => void;
}) {
  return <label className="compact-field">{label}<input key={value} type="number" min={min} max={max} defaultValue={value}
    onBlur={(e) => { const n = e.currentTarget.valueAsNumber; change(Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : value);
      e.currentTarget.value = String(Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : value); }}
    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} /></label>;
}

export function ToolControls(props: ControlsProps) {
  const { tool, brush, changeBrush, selection, floating, zoom, showMenu, view } = props;
  const ToolIcon = icons[toolFamily(tool)];
  const modes = familyModes(tool);
  const selectTool = tool === "select" || tool === "lasso" || tool === "wand";
  const brushWidth = brushTools.includes(tool);
  const fill = tool === "fill" || tool === "wand";
  const densityPressure = tool === "dither" || tool === "spray" || tool === "jumble";
  const pressure = brush.pressure === "density" && !densityPressure ? "off" : brush.pressure;
  const keyTitle = (name: string, id: ShortcutId) => [name, props.shortcut(id)].filter(Boolean).join(" · ");
  return <section className="controls" aria-label={label("工具属性", "Tool properties")}>
    <ToolIcon className="tool-current" aria-hidden />
    <div className="control-fields">
      {modes.length > 1 && <select aria-label={label("工具子模式", "Tool mode")} value={tool}
        onChange={(event) => props.onTool(event.currentTarget.value as Tool)}>
        {modes.map((mode) => <option key={mode} value={mode}>{toolName(mode)}</option>)}</select>}
      {brushWidth && <ToolNumber label={label("笔宽", "Size")} value={brush.width} min={1} max={32} change={(width) => changeBrush({ width })} />}
      {tool === "stamp" && <>
        {!props.hasStamp && <button type="button" onClick={props.onCaptureBrush}>{label("捕获选区", "Capture selection")}</button>}
        <button type="button" onClick={props.onManageBrushes}>{label("笔刷槽", "Stamps")}</button>
        <select aria-label={label("印章着色", "Stamp color")} value={brush.stampTint}
          onChange={(event) => changeBrush({ stampTint: event.currentTarget.value as BrushSettings["stampTint"] })}>
          <option value="original">{label("原色", "Original")}</option><option value="fgTint">{label("前景色", "Foreground")}</option>
        </select>
        <ToolNumber label={label("间距", "Spacing")} value={brush.stampSpacing} min={1} max={64}
          change={(stampSpacing) => changeBrush({ stampSpacing })} />
        <label className="check-field"><input type="checkbox" checked={brush.stampRandom}
          onChange={(event) => changeBrush({ stampRandom: event.currentTarget.checked })} />{label("随机翻转旋转", "Random transform")}</label>
      </>}
      {tool === "gradient" && <>
        <select aria-label={label("渐变形状", "Gradient shape")} value={brush.gradientKind}
          onChange={(event) => changeBrush({ gradientKind: event.currentTarget.value as BrushSettings["gradientKind"] })}>
          <option value="linear">{label("线性", "Linear")}</option><option value="radial">{label("径向", "Radial")}</option>
        </select>
        <select aria-label={label("渐变抖动", "Gradient dithering")} value={brush.gradientDither}
          onChange={(event) => changeBrush({ gradientDither: event.currentTarget.value as BrushSettings["gradientDither"] })}>
          <option value="none">{label("纯色阶", "Bands")}</option><option value="bayer2">Bayer 2×2</option>
          <option value="bayer4">Bayer 4×4</option><option value="bayer8">Bayer 8×8</option>
        </select>
        <ToolNumber label={label("中点 %", "Midpoint %")} value={brush.gradientMidpoint} min={1} max={99}
          change={(gradientMidpoint) => changeBrush({ gradientMidpoint })} />
        <button type="button" onClick={props.editRamp}>{label("色阶", "Ramp")}</button>
      </>}
      {tool === "bezier" && <select aria-label={label("曲线阶数", "Curve degree")} value={brush.curveDegree}
        onChange={(event) => changeBrush({ curveDegree: event.currentTarget.value === "2" ? 2 : 3 })}>
        <option value="2">{label("二次", "Quadratic")}</option><option value="3">{label("三次", "Cubic")}</option>
      </select>}
      {tool === "text" && <button type="button" onClick={props.onText}>{label("编辑文字", "Edit text")}</button>}
      {(tool === "spray" || tool === "jumble") && <>
        <ToolNumber label={label("半径", "Radius")} value={brush.sprayRadius} min={2} max={32}
          change={(sprayRadius) => changeBrush({ sprayRadius })} />
        <ToolNumber label={label("密度 %", "Density %")} value={brush.sprayDensity} min={5} max={100}
          change={(sprayDensity) => changeBrush({ sprayDensity })} />
        {tool === "spray" && <button type="button" onClick={props.editRamp}>{label("色阶", "Ramp")}</button>}
      </>}
      {(tool === "pencil" || tool === "eraser" || densityPressure) && <>
        <select aria-label={label("数位板压感", "Pen pressure")} value={pressure}
          onChange={(event) => changeBrush({ pressure: event.currentTarget.value as BrushSettings["pressure"] })}>
          <option value="off">{label("压感关", "Pressure off")}</option><option value="size">{label("压感笔宽", "Pressure size")}</option>
          {densityPressure && <option value="density">{label("压感密度", "Pressure density")}</option>}
        </select>
        {pressure !== "off" && <select aria-label={label("压感曲线", "Pressure curve")} value={brush.pressureCurve}
          onChange={(event) => changeBrush({ pressureCurve: event.currentTarget.value as BrushSettings["pressureCurve"] })}>
          <option value="soft">{label("柔和", "Soft")}</option><option value="linear">{label("线性", "Linear")}</option>
          <option value="firm">{label("硬朗", "Firm")}</option>
        </select>}
      </>}
      {(tool === "pencil" || tool === "eraser" || tool === "line") &&
        <select aria-label={label("笔刷形状", "Brush shape")} value={brush.shape} onChange={(e) => changeBrush({ shape: e.currentTarget.value as BrushSettings["shape"] })}>
          <option value="square">{label("方形", "Square")}</option><option value="circle">{label("圆形", "Circle")}</option></select>}
      {(tool === "pencil" || tool === "eraser") && <label className="check-field pilot-check">
        <input type="checkbox" aria-label={label("像素完美", "Pixel perfect")} checked={brush.perfect && brush.width === 1} disabled={brush.width > 1}
          onChange={(e) => changeBrush({ perfect: e.currentTarget.checked })} />{label("像素完美", "Pixel perfect")}</label>}
      {tool === "dither" && <>
        <select aria-label={label("抖动矩阵", "Dither matrix")} value={brush.pattern.kind}
          onChange={(e) => {
            const kind = e.currentTarget.value as BrushSettings["pattern"]["kind"];
            if (kind === "custom") props.customPattern(); else changeBrush({ pattern: { kind } });
          }}><option value="bayer2">Bayer 2×2</option><option value="bayer4">Bayer 4×4</option><option value="bayer8">Bayer 8×8</option>
          <option value="checker">{label("棋盘", "Checker")}</option><option value="diagonal">{label("斜线", "Diagonal stripes")}</option><option value="vertical">{label("竖纹", "Vertical stripes")}</option><option value="custom">{label("自定义", "Custom")}</option></select>
        {brush.pattern.kind === "custom" && <IconButton icon={SlidersHorizontal} title={label("编辑抖动矩阵", "Edit dither matrix")} click={props.customPattern} />}
        <select aria-label={label("抖动配色", "Dither colors")} value={brush.dual ? "two" : "one"} onChange={(e) => changeBrush({ dual: e.currentTarget.value === "two" })}>
          <option value="one">{label("单色", "Single color")}</option><option value="two">{label("双色", "Two colors")}</option></select>
      </>}
      {tool === "shade" && <>
        <select aria-label={label("明暗模式", "Shading mode")} value={brush.shadeMode} onChange={(e) => changeBrush({ shadeMode: e.currentTarget.value as BrushSettings["shadeMode"] })}>
          <option value="auto">{label("自动色相偏移", "Hue shift")}</option><option value="ramp">{label("调色板色阶", "Palette ramp")}</option></select>
        {brush.shadeMode === "auto" ? <ToolNumber label={label("强度", "Strength")} value={brush.shadeStrength} min={1} max={100}
          change={(shadeStrength) => changeBrush({ shadeStrength })} /> : <button type="button" onClick={props.editRamp}>{label("选取色阶", "Choose ramp")}</button>}
      </>}
      {fill && <>
        <ToolNumber label={label("容差", "Tolerance")} value={brush.tolerance} min={0} max={255} change={(tolerance) => changeBrush({ tolerance })} />
        <select aria-label={label("匹配范围", "Match range")} value={brush.contiguous ? "local" : "all"} onChange={(e) => changeBrush({ contiguous: e.currentTarget.value === "local" })}>
          <option value="local">{label("连续", "Contiguous")}</option><option value="all">{label("全局", "Global")}</option></select>
        <select aria-label={label("采样来源", "Sample source")} value={brush.sampleMerged ? "all" : "layer"} onChange={(e) => changeBrush({ sampleMerged: e.currentTarget.value === "all" })}>
          <option value="layer">{label("当前层", "Current layer")}</option><option value="all">{label("可见层", "Visible layers")}</option></select>
      </>}
      {(tool === "rect" || tool === "ellipse") && <select aria-label={label("形状填充", "Shape fill")} value={brush.shapeMode}
        onChange={(e) => changeBrush({ shapeMode: e.currentTarget.value as BrushSettings["shapeMode"] })}>
        <option value="stroke">{label("描边", "Outline")}</option><option value="fill">{label("实心", "Filled")}</option><option value="strokeAndFill">{label("双色", "Two colors")}</option></select>}
      {tool === "lasso" && <select aria-label={label("套索模式", "Lasso mode")} value={brush.polygon ? "polygon" : "free"}
        onChange={(e) => changeBrush({ polygon: e.currentTarget.value === "polygon" })}>
        <option value="free">{label("自由套索", "Freehand lasso")}</option><option value="polygon">{label("多边形", "Polygon")}</option></select>}
      {(selectTool || floating) && <>
        {selection?.bounds.w ? <span className="mono selection-size">{selection.bounds.w}×{selection.bounds.h}</span> : null}
        <IconButton icon={Focus} title={keyTitle(label("自由变换", "Free transform"), "transform")}
          click={() => props.transform("start")} disabled={!selection && !floating} />
        <IconButton icon={RotateCw} className="wide-transform" title={label("顺时针旋转 90°", "Rotate 90° clockwise")} click={() => props.transform("cw")} disabled={!selection && !floating} />
        <IconButton icon={FlipHorizontal2} className="wide-transform" title={label("水平翻转", "Flip horizontally")} click={() => props.transform("x")} disabled={!selection && !floating} />
        <IconButton icon={Ellipsis} title={label("更多变换操作", "More transform actions")} disabled={!selection && !floating} click={(e) => showMenu(e.currentTarget, [
          { text: label("顺时针旋转 90°", "Rotate 90° clockwise"), action: () => props.transform("cw") },
          { text: label("水平翻转", "Flip horizontally"), action: () => props.transform("x") },
          { text: label("逆时针旋转 90°", "Rotate 90° counterclockwise"), action: () => props.transform("ccw") },
          { text: label("垂直翻转", "Flip vertically"), action: () => props.transform("y") }, null,
          { text: "RotSprite", checked: brush.rotation === "rotsprite", action: () => changeBrush({ rotation: "rotsprite" }) },
          { text: label("最近邻旋转", "Nearest rotation"), checked: brush.rotation === "nearest", action: () => changeBrush({ rotation: "nearest" }) },
          { text: label("确认变换", "Commit transform"), action: () => props.transform("apply"), keys: props.shortcut("enter"), disabled: !floating },
          { text: label("取消变换", "Cancel transform"), action: () => props.transform("cancel"), keys: props.shortcut("cancel"), disabled: !floating },
        ])} />
      </>}
      {tool === "metadata" && <>
        <select aria-label={label("标注子类型", "Annotation type")} value={props.mode} onChange={(e) => props.onMode(e.currentTarget.value as AnnotationMode)}>
          {Object.entries(annotationNames).map(([id, name]) => <option key={id} value={id}>{label(...name)}</option>)}</select>
        {props.mode !== "pivot" && props.mode !== "slice9" && <>
          <input className="annotation-name" aria-label={label("标注名称", "Annotation name")} placeholder={label("名称", "Name")} maxLength={128}
            value={props.annotationName} onChange={(e) => props.onName(e.currentTarget.value)} />
          {props.mode !== "socket" && <label className="check-field"><input type="checkbox" checked={props.hold}
            onChange={(e) => props.onHold(e.currentTarget.checked)} />{label("延续后续帧", "Hold into next frames")}</label>}
        </>}
      </>}
    </div>
    <div className="zoom-controls" aria-label={label("缩放画布", "Canvas zoom")}>
      <IconButton icon={Minus} title={label("缩小", "Zoom out")} click={() => view?.step(-1)} />
      <button type="button" className="zoom-select mono" title={label("选择缩放比例", "Choose zoom")} onClick={(e) => showMenu(e.currentTarget, [
        { text: label("适应窗口", "Fit view"), keys: props.shortcut("fit"), action: () => view?.fit() },
        { text: label("实际像素 · 100%", "Actual pixels · 100%"), keys: props.shortcut("actual"), action: () => view?.scale(1) }, null,
        ...SCALES.filter((ratio) => ratio >= 0.25 && (ratio < 2 || [2, 4, 8, 16, 32].includes(ratio))).map((ratio) =>
          ({ text: ratio * 100 + "%", checked: zoom === ratio, action: () => view?.scale(ratio) })),
      ])}>{+(zoom * 100).toFixed(1)}%<ChevronDown /></button>
      <IconButton icon={Plus} title={label("放大", "Zoom in")} click={() => view?.step(1)} />
      <IconButton icon={Focus} title={keyTitle(label("适应窗口", "Fit view"), "fit")} click={() => view?.fit()} />
    </div>
  </section>;
}

type EditDoc = (apply: (doc: PixelDocument) => PixelDocument, label?: string) => void;
export type InspectorTab = "paint" | "engine" | "tile" | "light";
type PanelProps = {
  doc: PixelDocument; frame: number; layer: number; pixels: Pixels; blankPreview: boolean;
  valueCheck: boolean; themeChecker: "light" | "dark" | "slate";
  fg: string; bg: string; variant: string | null; liveRecolor: boolean; tab: InspectorTab;
  selectTab: (tab: InspectorTab) => void; edit: EditDoc; error: (error: unknown) => void;
  selectLayer: (id: LayerId) => void; setVariant: (id: string | null) => void; setLiveRecolor: (value: boolean) => void;
  choose: (color: string, secondary: boolean) => void; editColor: (index: number) => void; selectColor: (color: string) => void;
  editVariant: (id?: string) => void; renameLayer: (layer: Layer) => void; importReference: (file: File) => void;
  solo: (id: LayerId) => void; showMenu: OpenMenu;
  locale: Locale; paintReady: boolean; recentColors: readonly string[];
  addRamp: (colors: string[]) => void; openColor: (secondary: boolean) => void;
  openFx: (id: LayerId) => void; onPaperDoll: (change: PaperDollChange) => void; exportSlots: () => void;
  shortcut: (id: ShortcutId) => string;
  setOpacityDraft: (draft: { id: LayerId; opacity: number } | null) => void;
  engine: Omit<EnginePanelProps, "doc" | "frameIndex" | "previewPixels">;
  tile: ReactNode; lighting: ReactNode;
};

function Preview({ doc, frame, pixels, variant, blankPreview, valueCheck, themeChecker }: Pick<PanelProps,
  "doc" | "frame" | "pixels" | "variant" | "blankPreview" | "valueCheck" | "themeChecker">) {
  const [collapsed, setCollapsed] = useState(false);
  const [size, setSize] = useState<number | "fit">("fit");
  const [background, setBackground] = useState<string | null>(null);
  const previewBackground = background ?? "checker-" + themeChecker;
  const [color, setColor] = useState("#376f46");
  const [playing, setPlaying] = useState(false);
  const [tag, setTag] = useState("");
  const [index, setIndex] = useState(frame);
  const tagData = doc.tags.find(({ id }) => id === tag);
  const timing = doc.frames.map(({ durationMs }) => durationMs).join(",");
  const plan = useMemo(() => createPlaybackPlan(timing.split(",").map(Number).map((durationMs) => ({ durationMs })), tagData), [timing, tagData]);
  useEffect(() => {
    if (playing && !collapsed) return startPlayback(plan, { onFrame: setIndex, onFinish: () => setPlaying(false) });
  }, [playing, plan, collapsed]);
  const displayed = playing ? Math.min(index, doc.frames.length - 1) : frame;
  const preview = useMemo(() => displayed === frame ? blankPreview ? null : pixels
    : Object.keys(doc.frames[displayed].cels).length ? compositeFrame(doc, displayed, { forExport: true, variantId: variant }) : null,
    [doc, displayed, frame, pixels, variant, blankPreview]);
  return <section className="inspector-card live-card" aria-label={label("实时预览", "Live preview")}>
    <header>
      <button type="button" className="section-toggle" aria-expanded={!collapsed} onClick={() => setCollapsed(!collapsed)}>
        {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}{label("实时预览", "Live preview")}
      </button>
      <span className="spacer" /><span className="mono preview-index">{displayed + 1} / {doc.frames.length}</span>
    </header>
    {!collapsed && <>
      <div className={"live-preview checker " + previewBackground + (size === "fit" ? " fit" : "")}
        style={{ backgroundColor: background === "custom" ? color : background === "solid-black" ? "#000" : background === "solid-green" ? "#375e39" : undefined }}>
        <div className="preview-art" style={size !== "fit" ? { width: doc.width * size, height: doc.height * size } : undefined}>
          <Artwork width={doc.width} height={doc.height} pixels={preview} className={valueCheck ? "value-check-art" : undefined}
            label={label("播放预览图像", "Playback preview image")} />
        </div>
      </div>
      <div className="preview-tools"><div className="segments" aria-label={label("预览倍率", "Preview scale")}>
        {([1, 2, 4, "fit"] as const).map((factor) => <button key={factor} type="button" aria-pressed={size === factor}
          onClick={() => setSize(factor)}>{factor === "fit" ? "Fit" : factor + "×"}</button>)}</div>
        <select aria-label={label("预览背景", "Preview background")} value={previewBackground} onChange={(e) => setBackground(e.currentTarget.value)}>
          <option value="checker-slate">{label("深棋盘", "Slate checker")}</option><option value="checker-light">{label("浅棋盘", "Light checker")}</option><option value="solid-black">{label("黑色", "Black")}</option>
          <option value="checker-dark">{label("深色棋盘", "Dark checker")}</option>
          <option value="solid-green">{label("绿色", "Green")}</option><option value="custom">{label("自定义", "Custom")}</option></select>
        {background === "custom" && <input aria-label={label("自定义预览底色", "Custom preview background")} type="color" value={color} onChange={(e) => setColor(e.currentTarget.value)} />}
      </div>
      <div className="preview-tools"><select className="grow" aria-label={label("预览动画标签", "Preview animation tag")} value={tagData?.id ?? ""}
        onChange={(e) => setTag(e.currentTarget.value)}>
        <option value="">{label("全部帧", "All frames")}</option>{doc.tags.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
        <IconButton icon={playing ? Pause : Play} title={playing ? label("暂停实时预览", "Pause live preview") : label("播放实时预览", "Play live preview")} active={playing}
          click={() => setPlaying(!playing)} disabled={doc.frames.length < 2} /></div>
    </>}
  </section>;
}

function replaceSlots(doc: PixelDocument, palette: readonly string[]): PixelDocument {
  if (palette.length === doc.palette.length && palette.every((color, index) => color === doc.palette[index])) return doc;
  return { ...doc, palette: [...palette], paletteVariants: doc.paletteVariants.map((variant) => ({
    ...variant, colors: palette.map((color, index) => variant.colors[index] ?? color),
  })) };
}

const normalizedSwatch = (color: string) => formatColor(parseColor(color));

function PaletteCard(props: PanelProps) {
  const { doc, edit, fg, bg, variant, choose, editColor, selectColor, showMenu } = props;
  const source = useRef<HTMLInputElement>(null);
  const swatchSort = usePointerSort("x", (from, to) => edit((doc) => reorderPaletteColor(doc, Number(from), Number(to.key))));
  const activeVariant = doc.paletteVariants.find(({ id }) => id === variant);
  const colors = activeVariant ? doc.palette.map((color, index) => activeVariant.colors[index] ?? color) : doc.palette;
  const preset = PALETTE_PRESETS.find(({ colors }) => colors.length === doc.palette.length && colors.every((color, i) => color === doc.palette[i]));
  const extension = (file: File) => file.name.split(".").pop()?.toLowerCase();
  async function importPalette(file: File) {
    try {
      const suffix = extension(file);
      let colors: string[];
      if (suffix === "png") colors = parsePaletteStrip(await decodeLocalImage(file));
      else {
        const text = await file.text();
        colors = suffix === "gpl" ? parseGpl(text).colors : suffix === "pal" ? parsePal(text) : parseHex(text);
      }
      if (!colors.length) throw new Error(label("选中的文件没有可导入的颜色。", "No importable colors found in the selected file."));
      edit((latest) => replaceSlots(latest, colors));
    } catch (error) { props.error(error); }
  }
  function exportPalette(kind: "gpl" | "hex" | "pal" | "png") {
    try {
      const base = doc.name.replace(/[<>:"/\\|?*]/g, "_") || "palette";
      if (kind === "png") {
        const { pixels, width, height } = createPaletteStrip(colors);
        downloadPng(pixels, width, height, base + ".png");
      } else {
        const text = kind === "gpl" ? serializeGpl({ name: doc.name, colors }) : kind === "hex" ? serializeHex(colors) : serializePal(colors);
        downloadBlob(new Blob([text], { type: "text/plain" }), base + "." + kind);
      }
    } catch (error) { props.error(error); }
  }
  function menu(): MenuItem[] {
    return [
      { text: label("导入 GPL / HEX / PAL / PNG", "Import GPL / HEX / PAL / PNG"), action: () => source.current?.click() },
      ...(["gpl", "hex", "pal", "png"] as const).map((kind) => ({ text: label("导出 ", "Export ") + kind.toUpperCase(), disabled: !colors.length,
        action: () => exportPalette(kind) })),
      null,
      { text: label("提取当前帧色板", "Extract palette from current frame"), action: () => edit((doc) => replaceSlots(doc, extractPalette(doc, { maxColors: 256 }))) },
      { text: label("提取全工程色板", "Extract palette from project"), action: () => edit((doc) => replaceSlots(doc, extractPalette(doc, { source: "project", maxColors: 256 }))) },
      { text: label("按色相排序", "Sort by hue"), action: () => edit((doc) => sortPalette(doc, "hue")) },
      { text: label("按亮度排序", "Sort by luminance"), action: () => edit((doc) => sortPalette(doc, "luminance")) },
      { text: label("清理未使用颜色", "Remove unused colors"), action: () => edit(removeUnusedColors) }, null,
      { text: label("新建皮肤变体", "New palette skin"), action: () => props.editVariant() },
      { text: label("重命名当前皮肤", "Rename current skin"), disabled: !activeVariant, action: () => props.editVariant(variant ?? undefined) },
      { text: label("删除当前皮肤", "Delete current skin"), disabled: !activeVariant, action: () => { if (variant) edit((doc) => removePaletteVariant(doc, variant)); } },
    ];
  }
  function swatchMenu(index: number, color: string): MenuItem[] {
    return [
      { text: label("编辑颜色", "Edit color"), action: () => editColor(index) },
      { text: label("设为前景色", "Set as foreground"), action: () => choose(color, false) },
      { text: label("设为背景色", "Set as background"), action: () => choose(color, true) },
      { text: label("选中该颜色的像素", "Select pixels of this color"), action: () => selectColor(color) }, null,
      { text: label("删除色块", "Delete swatch"), action: () => edit((doc) => removePaletteColor(doc, index)) },
    ];
  }
  return <section className="inspector-card">
    <header><h2><Palette />{label("调色板", "Palette")}</h2><span className="spacer" />
      <IconButton icon={Link2} title={label("联动改色", "Live recolor")} active={props.liveRecolor} click={() => props.setLiveRecolor(!props.liveRecolor)} />
      <IconButton icon={Plus} title={label("添加前景色到色板", "Add foreground to palette")} click={() => edit((doc) => addPaletteColor(doc, fg))} />
      <IconButton icon={Ellipsis} title={label("调色板菜单", "Palette menu")} click={(event) => showMenu(event.currentTarget, menu())} /></header>
    <div className="palette-selectors">
      <select aria-label={label("调色板预设", "Palette preset")} value={preset?.id ?? ""} onChange={(e) => {
        const item = PALETTE_PRESETS.find(({ id }) => id === e.currentTarget.value);
        if (item) edit((doc) => replaceSlots(doc, item.colors));
      }}><option value="">{label("工程调色板", "Project palette")}</option>
        {PALETTE_PRESETS.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
      <select aria-label={label("配色皮肤", "Palette skin")} value={activeVariant?.id ?? ""} onChange={(e) => props.setVariant(e.currentTarget.value || null)}>
        <option value="">{label("默认皮肤", "Default skin")}</option>{doc.paletteVariants.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}</select>
    </div>
    <div className="palette-grid" data-sort-list onClickCapture={swatchSort.guardClick}>{colors.map((value, i) => {
      const color = formatColor(parseColor(value));
      const base = normalizedSwatch(doc.palette[i]);
      return <button key={i} type="button" className={"swatch checker checker-dark" + (swatchSort.active?.target === String(i) ? " sort-over" : "")}
        data-sort-key={String(i)} aria-label={color} title={color} aria-pressed={base === normalizedSwatch(fg)}
        onPointerDown={(event) => swatchSort.start(event, String(i))} onClick={() => choose(base, false)} onDoubleClick={() => editColor(i)}
        onContextMenu={(event) => { event.preventDefault(); showMenu({ x: event.clientX, y: event.clientY }, swatchMenu(i, base)); }}>
        <span style={{ backgroundColor: color }} />{base === normalizedSwatch(bg) && <i aria-hidden />}
      </button>;
    })}</div>
    <input ref={source} type="file" hidden accept=".gpl,.hex,.pal,.png" onChange={(event) => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void importPalette(file);
    }} />
  </section>;
}

const modes: Record<BlendMode, readonly [string, string]> = {
  normal: ["正常", "Normal"], multiply: ["正片叠底", "Multiply"], screen: ["滤色", "Screen"],
  overlay: ["叠加", "Overlay"], add: ["线性减淡", "Linear dodge"], darken: ["变暗", "Darken"],
  lighten: ["变亮", "Lighten"], softLight: ["柔光", "Soft light"], colorDodge: ["颜色减淡", "Color dodge"],
  colorBurn: ["颜色加深", "Color burn"], color: ["颜色", "Color"], luminosity: ["明度", "Luminosity"],
};

function Opacity({ layer, edit, preview }: { layer: Layer; edit: EditDoc; preview: PanelProps["setOpacityDraft"] }) {
  const [opacity, setOpacity] = useState(layer.opacity);
  const pending = useRef<number | null>(null);
  useEffect(() => { setOpacity(layer.opacity); }, [layer.opacity]);
  useEffect(() => () => preview(null), [preview]);
  function commit() {
    const next = pending.current;
    pending.current = null;
    if (next === null) return;
    preview(null);
    if (next !== layer.opacity) edit((doc) => updateLayer(doc, layer.id, { opacity: next }));
  }
  return <label className="opacity-field">{label("不透明度", "Opacity")}<input type="range" min={0} max={100} value={opacity}
    onChange={(e) => {
      const next = +e.currentTarget.value; pending.current = next; setOpacity(next); preview({ id: layer.id, opacity: next });
    }} onPointerUp={commit} onPointerCancel={commit} onKeyUp={commit} onBlur={commit} /><output className="mono">{opacity}%</output></label>;
}

function LayersCard(props: PanelProps) {
  const { doc, layer: selectedIndex, selectLayer, edit, showMenu, frame, solo, setOpacityDraft } = props;
  const source = useRef<HTMLInputElement>(null);

  const selected = doc.layers[selectedIndex];
  const children = useMemo(() => groupLayersByParent(doc.layers), [doc.layers]);
  const placement = { parentId: selected.kind === "group" ? selected.id : selected.parentId };
  const siblings = children.get(selected.parentId) ?? [];
  const selectionAt = siblings.indexOf(selected);
  const overLimit = doc.layers.length >= MAX_LAYERS;
  function shift(direction: number) {
    edit((doc) => reorderLayer(doc, selected.id, { parentId: selected.parentId, index: selectionAt + direction }));
  }
  function layerMenu(layer: Layer): MenuItem[] {
    return [
      { text: label("重命名", "Rename"), action: () => props.renameLayer(layer) },
      { text: label("复制图层", "Duplicate layer"), action: () => edit((doc) => duplicateLayer(doc, layer.id)), disabled: overLimit },
      { text: label("向下合并", "Merge down"), action: () => edit((doc) => mergeDown(doc, layer.id)), keys: props.shortcut("merge") },
      ...(layer.kind === "raster" ? [{ text: label("剪贴蒙版", "Clipping mask"), keys: props.shortcut("clipping"),
        checked: Boolean(layer.clippingMask), action: () => edit((doc) => toggleClippingMask(doc, layer.id), label("剪贴蒙版", "Clipping mask")) }] : []),
      ...(layer.kind === "group" && !layer.parentId ? [{ text: label("装备槽", "Equipment slot"),
        checked: layer.groupMode === "slot", action: () => edit((doc) => setGroupMode(doc, layer.id, layer.groupMode === "slot" ? "normal" : "slot"),
          label("切换装备槽", "Toggle equipment slot")) }] : []),
      ...(layer.kind !== "reference" ? [{ text: label("实时图层特效", "Live layer effects"), action: () => props.openFx(layer.id) }] : []),
      { text: label("删除图层", "Delete layer"), action: () => edit((doc) => removeLayer(doc, layer.id)), disabled: doc.layers.length === 1 },
      ...(layer.parentId ? [{ text: label("移到顶层", "Move to root"), action: () => edit((doc) => reorderLayer(doc, layer.id, { parentId: null })) }] : []),
    ];
  }
  const layerSort = usePointerSort("y", (from, { key, fraction }) => {
    const layer = doc.layers.find(({ id }) => id === key);
    if (!layer) return;
    const sameLevel = (children.get(layer.parentId) ?? []).filter(({ id }) => id !== from);
    const placement: LayerPlacement = layer.kind === "group" && fraction > 0.25 && fraction < 0.75
      ? { parentId: layer.id } : { parentId: layer.parentId, index: sameLevel.indexOf(layer) + Number(fraction < 0.5) };
    edit((doc) => reorderLayer(doc, from, placement));
  });
  function rows(parent: LayerId | null, depth: number): ReactNode[] {
    return [...(children.get(parent) ?? [])].reverse().flatMap((layer) => {
      const index = doc.layers.indexOf(layer);
      const celId = doc.frames[frame].cels[layer.id];
      const pixels = celId ? doc.celStore.get(celId) : undefined;
      const visible = isLayerEffectivelyVisible(doc.layers, index);
      const row = <div key={layer.id} className={"layer-row" + (layer.id === selected.id ? " selected" : "")
        + (visible ? "" : " hidden-layer") + (layerSort.active?.target === layer.id ? " layer-drop" : "")}
        data-sort-key={layer.id} style={{ paddingInlineStart: 3 + depth * 10 }} onContextMenu={(event) => {
          event.preventDefault(); selectLayer(layer.id); showMenu({ x: event.clientX, y: event.clientY }, layerMenu(layer));
        }}>
        <IconButton icon={layer.visible ? Eye : EyeOff} title={(layer.visible ? label("隐藏 ", "Hide ") : label("显示 ", "Show ")) + layer.name}
          click={(event) => event.altKey ? solo(layer.id) : edit((doc) => updateLayer(doc, layer.id, { visible: !layer.visible }))} />
        {layer.kind === "group" && <IconButton icon={layer.collapsed ? ChevronRight : ChevronDown}
          title={(layer.collapsed ? label("展开 ", "Expand ") : label("收起 ", "Collapse ")) + layer.name}
          click={() => edit((doc) => updateLayer(doc, layer.id, { collapsed: !layer.collapsed }))} />}
        <button type="button" className="layer-select" aria-current={layer.id === selected.id} title={layer.name}
          onPointerDown={(event) => layerSort.start(event, layer.id)} onClick={() => selectLayer(layer.id)} onDoubleClick={() => props.renameLayer(layer)}>
          <span className="layer-thumb checker checker-dark">
            {layer.kind === "group" ? layer.groupMode === "slot" ? <Shirt size={14} /> : layer.collapsed ? <Folder size={14} /> : <FolderOpen size={14} />
              : layer.kind === "reference" ? <Image size={14} />
                : layer.kind === "tilemap" ? <Grid3X3 size={14} />
                : <Artwork width={doc.width} height={doc.height} pixels={pixels ?? null} maxSide={26} />}</span>
          {layer.clippingMask && <CornerDownRight className="layer-mark" size={12} aria-label={label("剪贴蒙版", "Clipping mask")} />}
          <span>{layer.name}</span></button>
        {Boolean(layer.liveFx?.length) && <IconButton icon={Sparkles} className="layer-mark"
          title={label("实时图层特效 · ", "Live effects · ") + layer.name} active={layer.liveFx!.some(({ enabled }) => enabled)}
          click={() => props.openFx(layer.id)} />}
        {layer.kind === "raster" && <IconButton icon={Grid2X2} title={"Alpha Lock · " + layer.name} active={layer.alphaLock}
          click={() => edit((doc) => updateLayer(doc, layer.id, { alphaLock: !layer.alphaLock }))} />}
        <IconButton icon={layer.locked ? Lock : LockOpen} title={(layer.locked ? label("解锁 ", "Unlock ") : label("锁定 ", "Lock ")) + layer.name} active={layer.locked}
          click={() => edit((doc) => updateLayer(doc, layer.id, { locked: !layer.locked }))} />
      </div>;
      return layer.kind === "group" && !layer.collapsed ? [row, ...rows(layer.id, depth + 1)] : [row];
    });
  }
  const ref = selected.refImage;
  return <section className="inspector-card">
    <header><h2><Layers />{label("图层", "Layers")}</h2><span className="spacer" />
      <IconButton icon={Plus} title={[label("新建图层", "New layer"), props.shortcut("layer")].filter(Boolean).join(" · ")}
        disabled={overLimit} click={() => edit((doc) => addLayer(doc, label("新建图层", "New layer"), placement))} />
      <IconButton icon={Folder} title={label("新建图层组", "New layer group")} disabled={overLimit} click={() => edit((doc) => addGroup(doc, label("新建图层组", "New group"), placement))} />
      <IconButton icon={ImagePlus} title={label("导入参考图层", "Import reference layer")} disabled={overLimit} click={() => source.current?.click()} />
      <IconButton icon={Ellipsis} title={label("图层菜单", "Layer menu")} click={(event) => showMenu(event.currentTarget, [
        ...layerMenu(selected), null,
        { text: label("合并可见图层", "Merge visible layers"), action: () => edit((doc) => mergeVisible(doc, label("合并可见图层", "Merged layers"))) },
        { text: label("拼合图像", "Flatten image"), action: () => edit((doc) => flattenAll(doc, label("拼合图像", "Flattened image"))) },
      ])} /></header>
    <div className="layer-list" data-sort-list onClickCapture={layerSort.guardClick}>{rows(null, 0)}</div>
    <div className="layer-controls">
      <div className="layer-order"><label>{label("混合", "Blend")}<select aria-label={label("图层混合模式", "Layer blend mode")} value={selected.blendMode}
        onChange={(e) => { const blendMode = e.currentTarget.value as BlendMode; edit((doc) => updateLayer(doc, selected.id, { blendMode })); }}>
        {Object.entries(modes).map(([id, name]) => <option key={id} value={id}>{label(...name)}</option>)}</select></label>
        <span className="spacer" /><IconButton icon={ArrowUp} title={label("图层上移", "Move layer up")} disabled={selectionAt >= siblings.length - 1} click={() => shift(1)} />
        <IconButton icon={ArrowDown} title={label("图层下移", "Move layer down")} disabled={selectionAt <= 0} click={() => shift(-1)} /></div>
      <Opacity key={selected.id} layer={selected} edit={edit} preview={setOpacityDraft} />
      {ref && <details className="reference-options"><summary>{label("参考图位置与缩放", "Reference position and scale")}</summary>
        <div className="reference-fields">{(["x", "y", "scale"] as const).map((key) => <label key={key}>{key === "scale" ? label("倍率", "Scale") : key.toUpperCase()}
          <input key={ref[key]} type="number" step="any" aria-label={label("参考图 ", "Reference ") + key} defaultValue={ref[key]}
            onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
            onBlur={(e) => {
              const next = e.currentTarget.valueAsNumber;
              if (Number.isFinite(next) && next !== ref[key] && (key !== "scale" || next > 0)) {
                edit((doc) => updateReferenceLayer(doc, selected.id, { [key]: next }));
              } else e.currentTarget.value = String(ref[key]);
            }} /></label>)}</div>
        <div className="reference-fields">
          <button type="button" onClick={() => edit((doc) => placeReferenceLayer(doc, selected.id, "top"))}>{label("置顶", "Bring to top")}</button>
          <button type="button" onClick={() => edit((doc) => placeReferenceLayer(doc, selected.id, "bottom"))}>{label("置底", "Send to bottom")}</button>
        </div>
      </details>}
    </div>
    <input type="file" ref={source} accept="image/png,image/jpeg" hidden onChange={(event) => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) props.importReference(file);
    }} />
  </section>;
}

export function Inspector(props: PanelProps) {
  const { doc, frame, pixels, variant, blankPreview, valueCheck, themeChecker, tab, selectTab, locale } = props;
  const [pickerCollapsed, setPickerCollapsed] = useState(false);
  const [pickerTarget, setPickerTarget] = useState<ColorPickerTarget>("foreground");
  const [dollCollapsed, setDollCollapsed] = useState(false);
  const tabs = [["paint", t("inspector.drawing")], ["engine", t("inspector.engine")],
    ["tile", t("inspector.tiles")], ["light", t("inspector.lighting")]] as const;
  return <aside className="inspector" aria-label={label("检查器", "Inspector")}>
    <Preview doc={doc} frame={frame} pixels={pixels} variant={variant} blankPreview={blankPreview} valueCheck={valueCheck} themeChecker={themeChecker} />
    <div className="inspector-tabs" role="tablist" aria-label={label("检查器分页", "Inspector tabs")} onKeyDown={(event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const index = tabs.findIndex(([id]) => id === tab);
      const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
        : (index + (event.key === "ArrowLeft" ? -1 : 1) + tabs.length) % tabs.length;
      selectTab(tabs[next][0]);
      event.currentTarget.querySelectorAll("button")[next]?.focus();
    }}>
      {tabs.map(([id, label]) =>
        <button key={id} type="button" role="tab" id={"inspector-tab-" + id} aria-controls="inspector-panel" aria-selected={tab === id}
          onClick={() => selectTab(id)}>{label}</button>)}
    </div>
    <div className="inspector-content" role="tabpanel" id="inspector-panel" aria-labelledby={"inspector-tab-" + tab}>
      {tab === "paint" && <>
        {props.paintReady && <Suspense fallback={null}><LazyInlineColorPicker foreground={props.fg} background={props.bg} target={pickerTarget}
          collapsed={pickerCollapsed} recentColors={props.recentColors} onCollapsedChange={setPickerCollapsed} onTargetChange={setPickerTarget}
          onColorChange={(target, hex) => props.choose(hex, target === "background")} onAddRamp={props.addRamp}
          onOpenFullPicker={(target) => props.openColor(target === "background")} locale={locale} /></Suspense>}
        <PaletteCard {...props} /><LayersCard {...props} />
      </>}
      <Suspense fallback={<p className="panel-loading" role="status">{label("正在加载…", "Loading…")}</p>}>
        {tab === "engine" && <>
          <LazyEngine {...props.engine} doc={doc} frameIndex={frame} previewPixels={pixels} />
          <LazyPaperDoll doc={doc} variantId={variant} collapsed={dollCollapsed} onCollapsedChange={setDollCollapsed}
            onChange={props.onPaperDoll} onExport={props.exportSlots} locale={locale} />
        </>}
        {tab === "tile" && props.tile}
        {tab === "light" && props.lighting}
      </Suspense>
    </div>
  </aside>;
}
