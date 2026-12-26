import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ArrowDown, ArrowLeftRight, ArrowUp, Blend, Check, ChevronDown, ChevronLeft, ChevronRight, Circle, Crosshair, Ellipsis, Eraser,
  Eye, EyeOff, Focus, Folder, FolderOpen, Gamepad2, Grid2X2, Hand, ImagePlus, Layers, Link2, Lock, LockOpen, Minus,
  PaintBucket, Paintbrush, Palette, Pause, PenTool, Pencil, Pipette, Play, Plus, Scan, Shuffle, Slash,
  Square, Sun, WandSparkles, Grip, Lasso, SlidersHorizontal, Image, Sparkles, Grid3X3,
  CornerDownRight, Shirt, X, Wind, ListVideo, Move, Group, Ungroup, Copy, Trash2, Search, Maximize2, Minimize2, Pin,
} from "lucide-react";
import {
  CollapseChevron, CollapsibleSection, FillSlider, ScrubNumber, SegmentedControl, ToggleChip, VisualSelect,
} from "./components/ui/Controls";
import type { VisualSelectOption } from "./components/ui/Controls";
import { BrushDotGlyph, DitherGlyph, ShapeModeGlyph } from "./components/ui/PixelGlyphs";
import { Artwork, decodeLocalImage, downloadBlob, downloadPng } from "./Artwork";
import type { ViewActions } from "./Drawing";
import { useAgentFrame } from "./components/AgentDrawing";
import type { AgentDrawing } from "./core/agentDrawing";
import { SelectionControls } from "./components/SelectionControls";
import type { SelectionControlsProps } from "./components/SelectionControls";
import { BrushPresets } from "./components/BrushPresets";
import { isFreehand } from "./core/drawing/brushPresets";
import type { BrushSettings, BrushLibrary } from "./core/drawing/brushPresets";
import { SCALES } from "./Drawing";
import { familyModes, isSelectionTool, toolFamily, toolName, TOOLS } from "./shortcuts";
import type { ShortcutId, Tool, ToolFamily } from "./shortcuts";
import { IconButton, label, scrollToolbar, SearchField, usePointerSort } from "./ui";
import type { MenuItem, OpenMenu } from "./ui";
import type { AnnotationMode } from "./components/MetadataOverlay";
import type { EnginePanelProps } from "./components/EnginePanel";
import type { ColorPickerTarget } from "./components/InlineColorPicker";
import { useRampAnchor } from "./components/useRampAnchor";
import { ColorRamp } from "./components/ColorRamp";
import type { PickerOptions } from "./core/palette/eyedropper";
import type { PaperDollChange } from "./components/PaperDollPanel";
import { t } from "./core/i18n";
import type { ControlBarPosition, Locale } from "./core/settings";
import { compositeFrame } from "./core/compositor";
import { createPlaybackPlan, startPlayback } from "./core/timeline/playback";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { parseColor, formatColor } from "./core/palette/color";
import { createPaletteStrip, parseGpl, parseHex, parsePaletteStrip, parsePal, serializeGpl, serializeHex, serializePal } from "./core/palette/formats";
import { appendUniqueColors, extractPalette, removePaletteColor, removeUnusedColors, reorderPaletteColor, sortPalette } from "./core/palette/ops";
import { removePaletteVariant } from "./core/palette/swap";
import {
  addGroup, addLayer, flattenAll, groupLayersByParent, isLayerEffectivelyVisible, mergeDown, mergeVisible,
  placeReferenceLayer, reorderLayer, setGroupMode, toggleClippingMask, updateLayer, updateReferenceLayer,
} from "./core/layers";
import { dropLayers, layerOrder, layerRoots } from "./core/layers/multi";
import type { LayerAction } from "./core/layers/multi";
import type { MoveOptions } from "./core/layers/move";
import { LayoutHandle } from "./components/WorkspaceLayout";
import type { LayoutControls } from "./components/WorkspaceLayout";
import { layerAncestors } from "./core/layers/tree";
import type { BlendMode, Layer, LayerId, PixelDocument, Pixels } from "./core/types";
import { MAX_LAYERS } from "./core/types";

const icons = {
  pencil: Pencil, eraser: Eraser, dither: Grip, shade: Blend, fill: PaintBucket, picker: Pipette,
  line: Slash, rect: Square, ellipse: Circle, select: Scan, lasso: Lasso, wand: WandSparkles, move: Move, hand: Hand, metadata: Crosshair,
};
const LazyEngine = lazy(() => import("./components/EnginePanel").then(({ EnginePanel }) => ({ default: EnginePanel })));
const LazyPaperDoll = lazy(() => import("./components/PaperDollPanel"));
const LazyInlineColorPicker = lazy(() => import("./components/InlineColorPicker"));
const brushTools: Tool[] = ["pencil", "eraser", "dither", "shade", "line", "rect", "ellipse", "bezier"];
const annotationNames: Record<AnnotationMode, readonly [string, string]> = {
  pivot: ["锚点", "Pivot"], slice9: ["九宫格", "Nine-slice"], hitbox: ["攻击框", "Hitbox"], hurtbox: ["受击框", "Hurtbox"],
  collider: ["碰撞框", "Collider"], trigger: ["触发区", "Trigger"], socket: ["挂点", "Socket"],
};

export function ToolRail({ tool, fg, bg, select, color, swap, disabled, shortcut, showMenu }: {
  tool: Tool; fg: string; bg: string; select: (tool: Tool) => void; color: (secondary: boolean) => void; swap: () => void; disabled: boolean;
  shortcut: (id: ShortcutId) => string; showMenu: OpenMenu;
}) {
  return <aside className="rail" aria-label={label("绘制工具", "Drawing tools")}>
    <div className="rail-tools">{(Object.keys(TOOLS) as ToolFamily[]).map((name) =>
      <IconButton key={name} icon={icons[name]} className={"tool" + (familyModes(name).length > 1 ? " tool-family" : "")
        + (name === "line" || name === "move" ? " tool-group-start" : "")}
        title={[toolName(name), shortcut("tool." + name as ShortcutId)].filter(Boolean).join(" · ")}
        active={toolFamily(tool) === name} click={() => select(name)} disabled={disabled}
        onContextMenu={(event) => {
          const modes = familyModes(name);
          if (disabled || modes.length < 2) return;
          event.preventDefault();
          event.stopPropagation();
          showMenu({ x: event.clientX, y: event.clientY }, modes.map((mode) => ({
            text: toolName(mode), icon: icons[toolFamily(mode)], checked: tool === mode,
            keys: shortcut("tool." + mode as ShortcutId), action: () => select(mode),
          })));
        }} />)}</div>
    <div className="rail-colors">
      <div className="color-pair">
        <button className="back checker checker-slate" type="button" aria-label={label("编辑背景色", "Edit background color")}
          data-tip={label("背景色 ", "Background ") + bg} onClick={() => color(true)}>
          <span style={{ backgroundColor: bg }} /></button>
        <button className="front checker checker-slate" type="button" aria-label={label("编辑前景色", "Edit foreground color")}
          data-tip={label("前景色 ", "Foreground ") + fg} onClick={() => color(false)}>
          <span style={{ backgroundColor: fg }} /></button>
      </div>
      <IconButton icon={ArrowLeftRight} title={[label("交换前背景色", "Swap colors"), shortcut("swap")].filter(Boolean).join(" · ")} click={swap} />
    </div>
  </aside>;
}

type ControlsProps = SelectionControlsProps & {
  move: MoveOptions; setMove: (next: MoveOptions) => void; moveCount: number; frameCount: number;
  picker: PickerOptions; changePicker: (patch: Partial<PickerOptions>) => void;
  library: BrushLibrary; setLibrary: (next: BrushLibrary) => void;
  tool: Tool; brush: BrushSettings; changeBrush: (patch: Partial<BrushSettings>) => void;
  customPattern: () => void; editRamp: () => void;
  mode: AnnotationMode; annotationName: string; hold: boolean; onMode: (mode: AnnotationMode) => void;
  onName: (name: string) => void; onHold: (hold: boolean) => void;
  zoom: number; view: ViewActions | null; showMenu: OpenMenu;
  onTool: (tool: Tool) => void; onManageBrushes: () => void; onCaptureBrush: () => void;
  onText: () => void; hasStamp: boolean; shortcut: (id: ShortcutId) => string;
  dock: ControlBarPosition;
};

function ToolNumber({ label: text, value, min, max, change, prefix, unit, resetValue }: {
  label: string; value: number; min: number; max: number; change: (value: number) => void; prefix?: ReactNode; unit?: string; resetValue?: number;
}) {
  return <ScrubNumber compact resetValue={resetValue} label={text} ariaLabel={text} prefix={prefix} unit={unit} value={value} min={min} max={max} onChange={change} />;
}

/** Show paging only if the fields exceed the space available without arrows. */
function ToolFields({ vertical, children }: { vertical: boolean; children: ReactNode }) {
  const row = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ overflow: false, start: true, end: true });
  useLayoutEffect(() => {
    const el = row.current!;
    if (vertical) return;
    const wrapper = el.parentElement!;
    const measure = () => {
      const overflow = el.scrollWidth > wrapper.clientWidth + 1;
      const start = el.scrollLeft <= 1;
      const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
      setEdges(prev => prev.overflow === overflow && prev.start === start && prev.end === end
        ? prev : { overflow, start, end });
    };
    const observer = new ResizeObserver(measure);
    const watch = () => {
      observer.disconnect();
      observer.observe(wrapper);
      observer.observe(el);
      for (const child of el.children) observer.observe(child);
      measure();
    };
    const changes = new MutationObserver(watch);
    changes.observe(el, { childList: true });
    watch();
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [vertical]);

  const fields = <div ref={row} className="control-fields" onWheel={vertical ? undefined : scrollToolbar}>{children}</div>;
  if (vertical) return fields;
  function page(direction: number) {
    const el = row.current!;
    el.scrollBy({ left: direction * Math.max(1, Math.round(el.clientWidth * .8)),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }
  return <div className="control-pages">
    {edges.overflow && <IconButton icon={ChevronLeft} title={label("上一组工具属性", "Previous tool options")}
      disabled={edges.start} click={() => page(-1)} />}
    {fields}
    {edges.overflow && <IconButton icon={ChevronRight} title={label("下一组工具属性", "More tool options")}
      disabled={edges.end} click={() => page(1)} />}
  </div>;
}

export function ToolControls(props: ControlsProps) {
  const { tool, brush, changeBrush, floating, zoom, showMenu, view, dock } = props;
  const vertical = dock === "left" || dock === "right";
  const selectAlign = dock === "right" ? "right" : "left";
  const ToolIcon = floating ? Focus : icons[toolFamily(tool)];
  const modes = familyModes(tool);
  const selectTool = isSelectionTool(tool);
  const brushWidth = brushTools.includes(tool);
  const fill = tool === "fill" || tool === "wand";
  const densityPressure = (tool === "dither" && brush.pattern.kind.startsWith("bayer")) || tool === "spray" || tool === "jumble";
  const pressure = brush.pressure === "density" && !densityPressure ? "off" : brush.pressure;
  const keyTitle = (name: string, id: ShortcutId) => [name, props.shortcut(id)].filter(Boolean).join(" · ");
  const ditherPatternOptions: VisualSelectOption<BrushSettings["pattern"]["kind"]>[] = [
    { value: "bayer2", label: "Bayer 2×2", icon: <DitherGlyph kind="bayer2" /> },
    { value: "bayer4", label: "Bayer 4×4", icon: <DitherGlyph kind="bayer4" /> },
    { value: "bayer8", label: "Bayer 8×8", icon: <DitherGlyph kind="bayer8" /> },
    { value: "checker", label: label("棋盘", "Checker"), icon: <DitherGlyph kind="checker" /> },
    { value: "diagonal", label: label("斜线", "Diagonal"), icon: <DitherGlyph kind="diagonal" /> },
    { value: "vertical", label: label("竖纹", "Vertical"), icon: <DitherGlyph kind="vertical" /> },
    { value: "custom", label: label("自定义…", "Custom…"), icon: <DitherGlyph kind="custom" /> },
  ];
  const gradientDitherOptions: VisualSelectOption<BrushSettings["gradientDither"]>[] = [
    { value: "none", label: label("纯色阶", "Bands"), icon: <DitherGlyph kind="none" /> },
    { value: "bayer2", label: "Bayer 2×2", icon: <DitherGlyph kind="bayer2" /> },
    { value: "bayer4", label: "Bayer 4×4", icon: <DitherGlyph kind="bayer4" /> },
    { value: "bayer8", label: "Bayer 8×8", icon: <DitherGlyph kind="bayer8" /> },
  ];
  const curves = { soft: label("柔和", "Soft"), linear: label("线性", "Linear"), firm: label("硬朗", "Firm") };
  const pressureOptions = [{ value: "off", label: label("压感关", "Pressure off"), pressure: "off" as const,
    pressureCurve: brush.pressureCurve, icon: <PenTool size={12} /> },
    ...(["size", "density"] as const).flatMap((mode) => {
      if (mode === "density" && !densityPressure) return [];
      const name = mode === "size" ? label("笔宽", "Size") : label("密度", "Density");
      return (Object.keys(curves) as (keyof typeof curves)[]).map((curve) => ({
        value: mode + curve, label: name + " · " + curves[curve], icon: <PenTool size={12} />,
        pressure: mode, pressureCurve: curve,
      }));
    }),
  ];

  return <section
    className={`controls${vertical ? " is-vertical" : " is-horizontal"}`}
    data-dock={dock} data-selection={selectTool || !!floating || undefined} data-transform={!!floating || undefined}
    data-brush={!floating && isFreehand(tool) || undefined} data-pressure={pressure} data-region={!floating && fill ? tool : undefined}
    aria-label={label("工具属性", "Tool properties")}
  >
    <div className="controls-head">
      <span className="controls-tool-badge" aria-hidden="true">
        <ToolIcon className="tool-current" aria-hidden />
      </span>
      {!floating && modes.length > 1
        ? <VisualSelect size="sm" align={selectAlign} className="controls-tool-select" ariaLabel={label("工具子模式", "Tool mode")} value={tool}
            options={modes.map((mode) => ({ value: mode, label: toolName(mode) }))}
            onChange={(next) => props.onTool(next as Tool)} />
        : vertical && <span className="controls-tool-title">{floating ? label("变换", "Transform") : toolName(tool)}</span>}
    </div>
    <ToolFields key={floating ? "transform" : tool} vertical={vertical}>
      {!floating && <>
      {tool === "picker" && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("取色来源", "Sample source")} value={props.picker.source}
          options={[{ value: "visible", label: label("可见层", "Visible") }, { value: "layer", label: label("当前层", "Layer") }]}
          onChange={(source) => props.changePicker({ source })} />
        <ToggleChip icon={<Search size={12} />} label={label("放大镜", "Loupe")} checked={props.picker.loupe}
          onChange={(loupe) => props.changePicker({ loupe })} />
        <ToggleChip icon={<Lock size={12} />} label={label("保留透明度", "Keep alpha")}
          title={label("保留前景色或背景色原有的透明度", "Keep the current foreground or background alpha")}
          checked={props.picker.keepAlpha} onChange={(keepAlpha) => props.changePicker({ keepAlpha })} />
      </>}
      {tool === "move" && <>
        <span className="move-count">{props.moveCount} {label("层", "layers")}</span>
        <ToggleChip label={label("自动选层", "Auto pick")} checked={props.move.auto}
          onChange={(auto) => props.setMove({ ...props.move, auto })} />
        <ToggleChip label={label("吸附", "Snap")} checked={props.move.snap}
          onChange={(snap) => props.setMove({ ...props.move, snap })} />
        <VisualSelect size="sm" align={selectAlign} ariaLabel={label("移动范围", "Move range")}
          value={props.frameCount || props.move.scope !== "selected" ? props.move.scope : "current"}
          options={[
            { value: "current", label: label("当前帧", "This frame") },
            { value: "selected", label: label(`选中 ${props.frameCount} 帧`, `${props.frameCount} selected`), disabled: !props.frameCount },
            { value: "all", label: label("全部帧", "All frames") },
          ]} onChange={(scope) => props.setMove({ ...props.move, scope })} />
      </>}
      {isFreehand(tool) && <BrushPresets key={tool} tool={tool} library={props.library} setLibrary={props.setLibrary} select={props.onTool} />}
      {brushWidth && <ToolNumber label={label("笔宽", "Size")} unit="px"
        prefix={<BrushDotGlyph shape={brush.shape} size={brush.width} />}
        value={brush.width} resetValue={1} min={1} max={32} change={(width) => changeBrush({ width })} />}
      {tool === "stamp" && <>
        {!props.hasStamp && <button type="button" onClick={props.onCaptureBrush}>{label("捕获选区", "Capture selection")}</button>}
        <button type="button" onClick={props.onManageBrushes}>{label("笔刷槽", "Stamps")}</button>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("印章着色", "Stamp color")} value={brush.stampTint}
          options={[{ value: "original", label: label("原色", "Orig") }, { value: "fgTint", label: label("前景色", "FG") }]}
          onChange={(stampTint) => changeBrush({ stampTint })} />
        <ToolNumber label={label("间距", "Gap")} unit="px" value={brush.stampSpacing} min={1} max={64}
          change={(stampSpacing) => changeBrush({ stampSpacing })} />
        <ToggleChip icon={<Shuffle size={12} />} label={label("随机变换", "Random")} checked={brush.stampRandom}
          onChange={(stampRandom) => changeBrush({ stampRandom })} />
      </>}
      {tool === "gradient" && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("渐变形状", "Gradient shape")} value={brush.gradientKind}
          options={[{ value: "linear", label: label("线性", "Linear") }, { value: "radial", label: label("径向", "Radial") }]}
          onChange={(gradientKind) => changeBrush({ gradientKind })} />
        <VisualSelect size="sm" align={selectAlign} ariaLabel={label("渐变抖动", "Gradient dithering")} value={brush.gradientDither}
          options={gradientDitherOptions} onChange={(gradientDither) => changeBrush({ gradientDither })} />
        <ToolNumber label={label("中点", "Mid")} unit="%" value={brush.gradientMidpoint} min={1} max={99}
          change={(gradientMidpoint) => changeBrush({ gradientMidpoint })} />
        <button type="button" onClick={props.editRamp}>{label("色阶", "Ramp")}</button>
      </>}
      {tool === "bezier" && <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("曲线阶数", "Curve degree")} value={String(brush.curveDegree)}
        options={[{ value: "2", label: label("二次", "Quad") }, { value: "3", label: label("三次", "Cubic") }]}
        onChange={(val) => changeBrush({ curveDegree: val === "2" ? 2 : 3 })} />}
      {tool === "text" && <button type="button" onClick={props.onText}>{label("编辑文字", "Edit text")}</button>}
      {(tool === "spray" || tool === "jumble") && <>
        <ToolNumber label={label("半径", "Radius")} unit="px" value={brush.sprayRadius} resetValue={4} min={2} max={32}
          change={(sprayRadius) => changeBrush({ sprayRadius })} />
        <ToolNumber label={label("密度", "Density")} unit="%" value={brush.sprayDensity} min={5} max={100}
          change={(sprayDensity) => changeBrush({ sprayDensity })} />
        {tool === "spray" && <button type="button" onClick={props.editRamp}>{label("色阶", "Ramp")}</button>}
      </>}
      {isFreehand(tool) && <VisualSelect size="sm" align={selectAlign} ariaLabel={label("笔迹稳定器", "Stroke stabilizer")}
        value={brush.stabilizer} options={[
          { value: "off", label: label("稳定关", "Smoothing off") },
          { value: "low", label: label("稳定低", "Smooth low") },
          { value: "medium", label: label("稳定中", "Smooth medium") },
          { value: "high", label: label("稳定高", "Smooth high") },
        ]} onChange={(stabilizer) => changeBrush({ stabilizer })} />}
      {(tool === "pencil" || tool === "eraser" || tool === "dither" || densityPressure) &&
        <VisualSelect size="sm" align={selectAlign} className="brush-pressure" ariaLabel={label("数位板压感", "Pen pressure")}
          value={pressure === "off" ? pressure : pressure + brush.pressureCurve} options={pressureOptions}
          onChange={(value) => {
            const next = pressureOptions.find((option) => option.value === value);
            if (next) changeBrush({ pressure: next.pressure, pressureCurve: next.pressureCurve });
          }} />}
      {(tool === "pencil" || tool === "eraser" || tool === "line") &&
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("笔刷形状", "Brush shape")} value={brush.shape}
          options={[
            { value: "square", icon: <Square size={12} />, title: label("方形笔刷", "Square brush") },
            { value: "circle", icon: <Circle size={12} />, title: label("圆形笔刷", "Circle brush") },
          ]}
          onChange={(shape) => changeBrush({ shape })} />}
      {tool === "line" && <ToggleChip
        icon={<Grid2X2 size={12} />}
        label={label("2:1 等距", "2:1 Iso")}
        title={label("锁定 2:1 等距斜率与正交轴（像素等距建筑专用）", "Lock to pixel-art 2:1 isometric slopes and orthogonal axes")}
        checked={Boolean(brush.isoLock)}
        onChange={(isoLock) => changeBrush({ isoLock })} />}
      {(tool === "pencil" || tool === "eraser") && <><ToggleChip
        icon={<Sparkles size={12} />}
        label={label("像素完美", "Pixel perfect")}
        title={label("消除 L 形多余拐点（仅 1px 笔宽可用）", "Remove extra L-corners (1px brush only)")}
        checked={brush.perfect && brush.width === 1}
        disabled={brush.width > 1}
        onChange={(perfect) => changeBrush({ perfect })} />
        <ToggleChip className="brush-clean" icon={<WandSparkles size={12} />} label={label("修线", "Clean")}
          title={label("智能修线 · 消除笔迹中多余的单像素毛刺（仅 1px）", "Clean up one-pixel spikes in this stroke (1px only)")}
          checked={brush.cleanup && brush.width === 1} disabled={brush.width > 1}
          onChange={(cleanup) => changeBrush({ cleanup })} />
      </>}
      {tool === "dither" && <>
        <div className="control-pair">
          <VisualSelect size="sm" align={selectAlign} ariaLabel={label("抖动矩阵", "Dither matrix")} value={brush.pattern.kind}
            options={ditherPatternOptions}
            onChange={(kind) => {
              if (kind === "custom") props.customPattern(); else changeBrush({ pattern: { kind } });
            }} />
          {brush.pattern.kind === "custom" && <IconButton icon={SlidersHorizontal} title={label("编辑抖动矩阵", "Edit dither matrix")} click={props.customPattern} />}
        </div>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("抖动配色", "Dither colors")} value={brush.dual ? "two" : "one"}
          options={[{ value: "one", label: label("单色", "1-Color") }, { value: "two", label: label("双色", "2-Color") }]}
          onChange={(val) => changeBrush({ dual: val === "two" })} />
      </>}
      {tool === "shade" && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("明暗方向", "Shading direction")} value={brush.shadeDirection}
          options={[{ value: "lighten", label: label("提亮", "Lighten") }, { value: "darken", label: label("压暗", "Darken") }]}
          onChange={(shadeDirection) => changeBrush({ shadeDirection })} />
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("明暗模式", "Shading mode")} value={brush.shadeMode}
          options={[{ value: "auto", label: label("色相偏移", "Hue shift") }, { value: "ramp", label: label("色阶", "Ramp") }]}
          onChange={(shadeMode) => changeBrush({ shadeMode })} />
        {brush.shadeMode === "auto" ? <ToolNumber label={label("强度", "Str")} unit="%" value={brush.shadeStrength} min={1} max={100}
          change={(shadeStrength) => changeBrush({ shadeStrength })} /> : <button type="button" onClick={props.editRamp}>{label("选取色阶", "Choose ramp")}</button>}
      </>}
      {fill && <>
        <ToolNumber label={label("容差", "Tol")} value={brush.tolerance} min={0} max={255} resetValue={0} change={(tolerance) => changeBrush({ tolerance })} />
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("匹配范围", "Match range")}
          value={!brush.contiguous ? "all" : brush.diagonal ? "diagonal" : "local"}
          options={[
            { value: "local", label: label("连续", "Local"), title: label("上下左右相连", "Edge-connected pixels") },
            { value: "diagonal", label: label("含斜角", "Diagonal"), title: label("包括只在角上相连的像素", "Connect pixels touching at corners too") },
            { value: "all", label: label("全局", "Global"), title: label("全部相近颜色，忽略封口", "All matching colors, ignoring gaps") },
          ]}
          onChange={(val) => changeBrush({ contiguous: val !== "all", diagonal: val === "diagonal" })} />
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("采样来源", "Sample source")} value={brush.sampleMerged ? "all" : "layer"}
          options={[{ value: "layer", label: label("当前层", "Layer") }, { value: "all", label: label("可见层", "Merged") }]}
          onChange={(val) => changeBrush({ sampleMerged: val === "all" })} />
        {brush.contiguous && <span className="region-option" data-tip={label("临时封住同色横线或竖线的小缺口，0 为关闭", "Bridge gaps in same-color horizontal or vertical lines. Set to 0 to disable.")}>
          <ToolNumber label={label("封口", "Gap")} value={brush.closeGap} min={0} max={3} resetValue={0} unit="px"
            change={(closeGap) => changeBrush({ closeGap })} />
        </span>}
        <span className="region-option" data-tip={label("正数向外扩，负数向内缩。双击标签归零", "Positive expands, negative shrinks. Double-click the label to reset.")}>
          <ToolNumber label={label("扩缩", "Grow")} value={brush.regionOffset} min={-4} max={4} resetValue={0} unit="px"
            change={(regionOffset) => changeBrush({ regionOffset })} />
        </span>
      </>}
      {(tool === "rect" || tool === "ellipse") && <SegmentedControl size="xs" fullWidth={vertical} className="controls-shape-seg" ariaLabel={label("形状填充", "Shape fill")} value={brush.shapeMode}
        options={[
          { value: "stroke", icon: <ShapeModeGlyph mode="stroke" />, label: label("描边", "Line") },
          { value: "fill", icon: <ShapeModeGlyph mode="fill" />, label: label("实心", "Fill") },
          { value: "strokeAndFill", icon: <ShapeModeGlyph mode="strokeAndFill" />, label: label("双色", "Both") },
        ]}
        onChange={(shapeMode) => changeBrush({ shapeMode })} />}
      {tool === "lasso" && <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("套索模式", "Lasso mode")} value={brush.polygon ? "polygon" : "free"}
        options={[{ value: "free", label: label("自由", "Free") }, { value: "polygon", label: label("多边形", "Poly") }]}
        onChange={(val) => changeBrush({ polygon: val === "polygon" })} />}
      {tool === "metadata" && <>
        <VisualSelect size="sm" align={selectAlign} ariaLabel={label("标注子类型", "Annotation type")} value={props.mode}
          options={(Object.entries(annotationNames) as Array<[AnnotationMode, readonly [string, string]]>).map(([id, name]) => ({
            value: id, label: label(...name),
          }))}
          onChange={(next) => props.onMode(next)} />
        {props.mode !== "pivot" && props.mode !== "slice9" && <>
          <input className="annotation-name" aria-label={label("标注名称", "Annotation name")} placeholder={label("名称", "Name")} maxLength={128}
            value={props.annotationName} onChange={(e) => props.onName(e.currentTarget.value)} />
          {props.mode !== "socket" && <ToggleChip label={label("延续帧", "Hold")} checked={props.hold} onChange={props.onHold} />}
        </>}
      </>}
      </>}
      {(selectTool || floating) && <SelectionControls {...props} vertical={vertical} rotation={brush.rotation}
        rotateWith={(rotation) => changeBrush({ rotation })} />}
    </ToolFields>
    {floating && <div className="selection-confirm">
      <IconButton icon={X} title={keyTitle(label("取消变换", "Cancel transform"), "cancel")} click={() => props.transform("cancel")} />
      <IconButton icon={Check} title={keyTitle(label("确认变换", "Commit transform"), "enter")} click={() => props.transform("apply")} />
    </div>}
    <div className="zoom-controls" aria-label={label("缩放画布", "Canvas zoom")}>
      <IconButton icon={Minus} title={label("缩小", "Zoom out")} click={() => view?.step(-1)} />
      <button type="button" className="zoom-select mono" data-tip={label("选择缩放比例", "Choose zoom")} onClick={(e) => showMenu(e.currentTarget, [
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
type PanelProps = LayoutControls & {
  agentJob?: AgentDrawing;
  selectedIds: LayerId[]; layerAction: (action: LayerAction, ids?: LayerId[]) => void;
  moveTool: () => void;
  frameCache?: import("./core/frameCache").FrameCache | null;
  doc: PixelDocument; frame: number; layer: number; pixels: Pixels; blankPreview: boolean;
  valueCheck: boolean; themeChecker: "light" | "dark" | "slate";
  fg: string; bg: string; variant: string | null; liveRecolor: boolean; tab: InspectorTab;
  selectTab: (tab: InspectorTab) => void; edit: EditDoc; error: (error: unknown) => void;
  selectLayer: (id: LayerId, toggle?: boolean, range?: boolean, order?: LayerId[]) => void; setVariant: (id: string | null) => void; setLiveRecolor: (value: boolean) => void;
  choose: (color: string, secondary: boolean, remember?: boolean) => void; editColor: (index: number) => void; selectColor: (color: string) => void;
  locatedLayer?: { id: LayerId };
  editVariant: (id?: string) => void; renamingLayer?: LayerId | null; renameLayer: (id: LayerId | null) => void; importReference: (file: File) => void;
  solo: (id: LayerId) => void; showMenu: OpenMenu;
  locale: Locale; paintReady: boolean; recentColors: readonly string[];
  favorites: readonly string[]; favorite: (hex: string) => void; setGradientRamp: (ramp: string) => void;
  addRamp: (colors: string[]) => void; setShadingRamp?: (ramp: string) => void; openColor: (secondary: boolean) => void;
  openFx: (id: LayerId) => void; onPaperDoll: (change: PaperDollChange) => void; exportSlots: () => void;
  shortcut: (id: ShortcutId) => string;
  setOpacityDraft: (draft: { id: LayerId; opacity: number } | null) => void;
  engine: Omit<EnginePanelProps, "doc" | "frameIndex" | "previewPixels">;
  tile: ReactNode; lighting: ReactNode;
};

function Preview({ agentJob, doc, frame, pixels, variant, frameCache, blankPreview, valueCheck, themeChecker, layout, adjust }: LayoutControls & Pick<PanelProps,
  "agentJob" | "doc" | "frame" | "pixels" | "variant" | "frameCache" | "blankPreview" | "valueCheck" | "themeChecker">) {
  const collapsed = layout.hidePreview;
  const [size, setSize] = useState<number | "fit">("fit");
  const [background, setBackground] = useState<string | null>(null);
  const previewBackground = background ?? "checker-" + themeChecker;
  const [color, setColor] = useState("#376f46");
  const [backdropUrl, setBackdropUrl] = useState<string | null>(null);
  const [backdropScale, setBackdropScale] = useState<1 | 2 | 3>(1);
  const [scrollSpeed, setScrollSpeed] = useState<number>(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [stageToolsOpen, setStageToolsOpen] = useState(false);
  const [tagChain, setTagChain] = useState<string[]>([]);
  const [chainCursor, setChainCursor] = useState(0);
  const backdropInputRef = useRef<HTMLInputElement>(null);
  const [playing, setPlaying] = useState(false);
  const [tag, setTag] = useState("");
  const [index, setIndex] = useState(frame);

  useEffect(() => () => { if (backdropUrl) URL.revokeObjectURL(backdropUrl); }, [backdropUrl]);

  const validChain = useMemo(
    () => tagChain.filter((id) => doc.tags.some((t) => t.id === id)),
    [tagChain, doc.tags],
  );
  const activeChainTagId = validChain.length > 0 ? validChain[chainCursor % validChain.length] : null;
  const tagData = doc.tags.find(({ id }) => id === (activeChainTagId ?? tag));
  const timing = doc.frames.map(({ durationMs }) => durationMs).join(",");
  const plan = useMemo(() => {
    const frameDurations = timing.split(",").map(Number).map((durationMs) => ({ durationMs }));
    if (activeChainTagId && tagData && validChain.length > 1) {
      return createPlaybackPlan(frameDurations, { ...tagData, loop: false });
    }
    return createPlaybackPlan(frameDurations, tagData);
  }, [timing, tagData, activeChainTagId, validChain.length]);

  useEffect(() => {
    if (doc.frames.length < 2) setPlaying(false);
  }, [doc.frames.length]);

  useEffect(() => {
    if (!playing || collapsed) return;
    return startPlayback(plan, {
      onFrame: setIndex,
      onFinish: () => {
        if (validChain.length > 1) {
          setChainCursor((c) => (c + 1) % validChain.length);
        } else {
          setPlaying(false);
        }
      },
    });
  }, [playing, plan, collapsed, validChain.length]);

  useEffect(() => {
    if (!playing || collapsed || scrollSpeed === 0) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      setScrollOffset((prev) => (prev + scrollSpeed * dt) % 1024);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, collapsed, scrollSpeed]);

  const displayed = playing ? Math.min(index, doc.frames.length - 1) : frame;
  const liveInk = useAgentFrame(collapsed ? undefined : agentJob, doc, displayed, variant);
  const preview = useMemo(() => displayed === frame ? blankPreview ? null : pixels
    : Object.keys(doc.frames[displayed].cels).length ? frameCache?.pixels(displayed) ?? compositeFrame(doc, displayed, { forExport: true, variantId: variant }) : null,
    [doc, displayed, frame, pixels, variant, frameCache, blankPreview]);

  function loadBackdrop(file: File) {
    if (backdropUrl) URL.revokeObjectURL(backdropUrl);
    const url = URL.createObjectURL(file);
    setBackdropUrl(url);
    setBackground("backdrop");
  }

  const useBackdrop = background === "backdrop" && Boolean(backdropUrl);
  const previewStyle: React.CSSProperties = {
    backgroundColor: background === "custom" ? color : background === "solid-black" ? "#000" : background === "solid-green" ? "#375e39" : undefined,
    ...(useBackdrop ? {
      backgroundImage: `url("${backdropUrl}")`,
      backgroundRepeat: "repeat-x",
      backgroundSize: `auto ${backdropScale * 100}%`,
      imageRendering: "pixelated",
    } : {}),
    ...(scrollSpeed !== 0 ? {
      backgroundPositionX: `${Math.round(scrollOffset)}px`,
    } : {}),
  };

  return <section className={"inspector-card live-card" + (collapsed ? " is-collapsed" : "")} aria-label={label("实时预览", "Live preview")}>
    <header>
      <button type="button" className="section-toggle" aria-expanded={!collapsed} onClick={() => adjust({ hidePreview: !collapsed })}>
        <CollapseChevron open={!collapsed} size={14} />{label("实时预览", "Live preview")}
      </button>
      <IconButton
        icon={Wind}
        title={label("防滑步滚轴、实景衬底与 Tag 串联", "Scroll stage, game backdrop & tag queue")}
        active={stageToolsOpen || scrollSpeed !== 0 || useBackdrop || validChain.length > 0}
        click={() => setStageToolsOpen((v) => !v)}
      />
      {!collapsed && doc.frames.length > 1 && <IconButton icon={playing ? Pause : Play}
        title={playing ? label("暂停实时预览", "Pause live preview") : label("播放实时预览", "Play live preview")}
        active={playing} click={() => setPlaying(!playing)} />}
      <span className="mono preview-index">{displayed + 1} / {doc.frames.length}</span>
    </header>
    <CollapsibleSection open={!collapsed}>
      <div className={"live-preview" + (useBackdrop ? " is-backdrop" : " checker " + previewBackground) + (size === "fit" ? " fit" : "")}
        style={previewStyle}>
        <div className="preview-art" style={size !== "fit" ? { width: doc.width * size, height: doc.height * size } : undefined}>
          <Artwork width={doc.width} height={doc.height} pixels={liveInk?.pixels ?? preview} className={valueCheck ? "value-check-art" : undefined}
            label={label("播放预览图像", "Playback preview image")} />
        </div>
      </div>
      <LayoutHandle size="preview" title={label("调整预览高度", "Resize preview")} layout={layout} adjust={adjust} />
      <div className="preview-tools">
        <SegmentedControl size="xs" ariaLabel={label("预览倍率", "Preview scale")} value={String(size)}
          options={[
            { value: "1", label: "1×" }, { value: "2", label: "2×" }, { value: "4", label: "4×" }, { value: "fit", label: "Fit" },
          ]}
          onChange={(val) => setSize(val === "fit" ? "fit" : Number(val))} />
        <VisualSelect size="xs" className="grow" align="right" ariaLabel={label("预览背景", "Preview background")} value={previewBackground}
          options={[
            { value: "checker-slate", label: label("石板棋盘", "Slate") },
            { value: "checker-dark", label: label("深色棋盘", "Dark") },
            { value: "checker-light", label: label("浅色棋盘", "Light") },
            { value: "solid-black", label: label("纯黑", "Black") },
            { value: "solid-green", label: label("纯绿", "Green") },
            { value: "custom", label: label("自定义", "Custom") },
            { value: "backdrop", label: label("实景图", "Backdrop") },
          ]}
          onChange={(next) => {
            setBackground(next);
            if (next === "backdrop" && !backdropUrl) backdropInputRef.current?.click();
          }} />
        {background === "custom" && <input aria-label={label("自定义预览底色", "Custom preview background")} type="color" value={color} onChange={(e) => setColor(e.currentTarget.value)} />}
        {background === "backdrop" && (
          <IconButton icon={ImagePlus} title={label("选择游戏实景背景图", "Choose game backdrop image")} click={() => backdropInputRef.current?.click()} />
        )}
      </div>
      {doc.tags.length > 0 && <div className="preview-tools">
        <VisualSelect size="xs" className="grow" ariaLabel={label("预览动画标签", "Preview animation tag")} value={tagData?.id ?? ""}
          options={[
            { value: "", label: label("全部帧", "All frames") },
            ...doc.tags.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={(next) => { setTag(next); setTagChain([]); setChainCursor(0); }} />
      </div>}
      {stageToolsOpen && (
        <div className="pp-stage-panel">
          <div className="pp-stage-row">
            <span className="pp-stage-label">{label("背景滚轴", "Scroll")}</span>
            <SegmentedControl
              size="xs"
              ariaLabel={label("防滑步滚轴速度", "Background scroll speed")}
              value={String(scrollSpeed)}
              options={[
                { value: "-64", label: "«" },
                { value: "-32", label: "‹" },
                { value: "0", label: label("停", "Off") },
                { value: "32", label: "›" },
                { value: "64", label: "»" },
              ]}
              onChange={(val) => setScrollSpeed(Number(val))}
            />
          </div>
          {useBackdrop && (
            <div className="pp-stage-row">
              <span className="pp-stage-label">{label("衬底倍率", "Backdrop")}</span>
              <SegmentedControl
                size="xs"
                ariaLabel={label("实景衬底缩放倍率", "Backdrop scale")}
                value={String(backdropScale)}
                options={[
                  { value: "1", label: "1×" },
                  { value: "2", label: "2×" },
                  { value: "3", label: "3×" },
                ]}
                onChange={(val) => setBackdropScale(Number(val) as 1 | 2 | 3)}
              />
            </div>
          )}
          {doc.tags.length > 1 && (
            <div className="pp-stage-chain">
              <div className="pp-stage-row">
                <span className="pp-stage-label"><ListVideo size={11} aria-hidden="true" />{label("串联试播", "Tag queue")}</span>
                {validChain.length > 0 && (
                  <button type="button" className="pp-chip-btn" onClick={() => { setTagChain([]); setChainCursor(0); }}>
                    {label("清空", "Clear")}
                  </button>
                )}
              </div>
              <div className="pp-stage-tags">
                {doc.tags.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="pp-chip-btn" aria-pressed={activeChainTagId === item.id}
                    onClick={() => {
                      setTagChain((prev) => [...prev.slice(-7), item.id]);
                      if (!playing) setPlaying(true);
                    }}
                  >
                    + {item.name}
                  </button>
                ))}
              </div>
              {validChain.length > 0 && (
                <div className="pp-stage-queue mono">
                  {validChain.map((id, idx) => {
                    const name = doc.tags.find((t) => t.id === id)?.name ?? id;
                    return (
                      <span key={`${id}-${idx}`} className={idx === chainCursor % validChain.length ? "is-now" : undefined}>
                        {idx > 0 ? " → " : ""}{name}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <input
        ref={backdropInputRef}
        hidden
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          if (f) loadBackdrop(f);
          e.currentTarget.value = "";
        }}
      />
    </CollapsibleSection>
  </section>;
}

function replaceSlots(doc: PixelDocument, palette: readonly string[]): PixelDocument {
  if (palette.length === doc.palette.length && palette.every((color, index) => color === doc.palette[index])) return doc;
  return { ...doc, palette: [...palette], paletteVariants: doc.paletteVariants.map((variant) => ({
    ...variant, colors: palette.map((color, index) => variant.colors[index] ?? color),
  })) };
}

const normalizedSwatch = (color: string) => formatColor(parseColor(color));

function PaletteCard(props: PanelProps & { openRamp: (button: HTMLButtonElement) => void; rampOpen: boolean }) {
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
      { text: props.favorites.includes(color) ? label("取消收藏此色", "Remove favorite") : label("收藏此色", "Favorite color"),
        action: () => props.favorite(color) },
      { text: label("选中该颜色的像素", "Select pixels of this color"), action: () => selectColor(color) }, null,
      { text: label("删除色块", "Delete swatch"), action: () => edit((doc) => removePaletteColor(doc, index)) },
    ];
  }
  return <section className={"inspector-card palette-card" + (props.layout.hidePalette ? " is-collapsed" : "")}>
    <header><button type="button" className="section-toggle" aria-expanded={!props.layout.hidePalette}
      onClick={() => props.adjust({ hidePalette: !props.layout.hidePalette })}>
      <CollapseChevron open={!props.layout.hidePalette} size={14} />{label("调色板", "Palette")}</button>
      <IconButton icon={Sparkles} title={label("色阶工具", "Color ramps")} active={props.rampOpen}
        click={(e) => props.openRamp(e.currentTarget)} />
      <IconButton icon={Link2} title={label("联动改色", "Live recolor")} active={props.liveRecolor} click={() => props.setLiveRecolor(!props.liveRecolor)} />
      <IconButton icon={Plus} title={label("添加前景色到色板", "Add foreground to palette")} click={() => edit((doc) => appendUniqueColors(doc, [fg]))} />
      <IconButton icon={Ellipsis} title={label("调色板菜单", "Palette menu")} click={(event) => showMenu(event.currentTarget, menu())} /></header>
    <CollapsibleSection open={!props.layout.hidePalette}>
    <div className="palette-selectors">
      <VisualSelect size="xs" ariaLabel={label("调色板预设", "Palette preset")} value={preset?.id ?? ""}
        options={[
          { value: "", label: label("工程调色板", "Project palette") },
          ...PALETTE_PRESETS.map(({ id, name }) => ({ value: id, label: name })),
        ]}
        onChange={(val) => {
          const item = PALETTE_PRESETS.find(({ id }) => id === val);
          if (item) edit((doc) => replaceSlots(doc, item.colors));
        }} />
      <VisualSelect size="xs" align="right" ariaLabel={label("配色皮肤", "Palette skin")} value={activeVariant?.id ?? ""}
        options={[
          { value: "", label: label("默认皮肤", "Default skin") },
          ...doc.paletteVariants.map(({ id, name }) => ({ value: id, label: name })),
        ]}
        onChange={(val) => props.setVariant(val || null)} />
    </div>
    <div className="palette-grid" data-sort-list onClickCapture={swatchSort.guardClick}>{colors.map((value, i) => {
      const color = formatColor(parseColor(value));
      const base = normalizedSwatch(doc.palette[i]);
      return <button key={i} type="button" className={"swatch checker checker-slate" + (swatchSort.active?.target === String(i) ? " sort-over" : "")}
        data-sort-key={String(i)} aria-label={color} title={color} aria-pressed={base === normalizedSwatch(fg)}
        onPointerDown={(event) => swatchSort.start(event, String(i))} onClick={(event) => choose(base, event.shiftKey)} onDoubleClick={() => editColor(i)}
        onContextMenu={(event) => { event.preventDefault(); showMenu({ x: event.clientX, y: event.clientY }, swatchMenu(i, base)); }}>
        <span style={{ backgroundColor: color }} />{base === normalizedSwatch(bg) && <i aria-hidden />}
      </button>;
    })}</div>
    </CollapsibleSection>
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
  return <FillSlider label={label("不透明度", "Opacity")} min={0} max={100} value={opacity} displayValue={`${opacity}%`}
    className="opacity-field"
    onChange={(next) => {
      pending.current = next; setOpacity(next); preview({ id: layer.id, opacity: next });
    }} onCommit={commit} />;
}

function LayerNameInput({ layer, edit, renameLayer, order }: Pick<PanelProps, "edit" | "renameLayer"> & { layer: Layer; order: LayerId[] }) {
  return <input type="text" className="layer-name-input" aria-label={label("图层名称", "Layer name")}
    defaultValue={layer.name} maxLength={128} autoFocus spellCheck={false}
    onFocus={(event) => {
      event.currentTarget.select();
      event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
    }}
    onContextMenu={(event) => event.stopPropagation()}
    onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === "Tab") {
        const next = order[order.indexOf(layer.id) + (event.shiftKey ? -1 : 1)];
        if (next) {
          event.preventDefault();
          event.currentTarget.blur();
          renameLayer(next);
        }
        return;
      }
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      if (event.key === "Escape") event.currentTarget.value = layer.name;
      event.currentTarget.blur();
    }}
    onBlur={(event) => {
      const value = event.currentTarget.value;
      const name = value.trim();
      renameLayer(null);
      if (name && name !== layer.name && value !== layer.name) {
        edit((doc) => updateLayer(doc, layer.id, { name }), label("重命名图层", "Rename layer"));
      }
    }} />;
}

function LayersCard(props: PanelProps) {
  const { doc, layer: selectedIndex, selectLayer, edit, showMenu, frame, solo, setOpacityDraft } = props;
  const source = useRef<HTMLInputElement>(null);

  const selected = doc.layers[selectedIndex];
  const { selectedIds, layerAction, layout, adjust } = props;
  const multi = selectedIds.length > 1;
  const [search, setSearch] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const filter = search?.trim().toLowerCase() ?? "";
  const matches = useMemo(() => {
    if (!filter) return null;
    const ids = new Set<LayerId>();
    doc.layers.forEach((node, i) => {
      if (node.name.toLowerCase().includes(filter) || props.renamingLayer === node.id)
        layerAncestors(doc.layers, i).forEach((parent) => ids.add(parent.id));
    });
    return ids;
  }, [filter, doc.layers, props.renamingLayer]);
  // Search and F2 can reveal a child without editing its parents or creating an undo step.
  const located = props.locatedLayer?.id === selected.id ? props.locatedLayer : undefined;
  const reveal = located || props.renamingLayer === selected.id ? layerAncestors(doc.layers, selectedIndex).slice(1) : [];
  const displayLayers = reveal.length ? doc.layers.map((node) => reveal.includes(node) ? { ...node, collapsed: false } : node) : doc.layers;
  const order = layerOrder(displayLayers, !!matches).filter((node) => !matches || matches.has(node.id)).map((node) => node.id);
  useLayoutEffect(() => { if (located) setSearch(null); }, [located]);
  useLayoutEffect(() => {
    list.current?.querySelector(".layer-row.current")?.scrollIntoView({ block: "nearest" });
  }, [selected.id, props.renamingLayer, located, !!filter]);
  const roots = layerRoots(doc.layers, selectedIds);
  const groupsOnly = roots.every((node) => node.kind === "group");
  const children = useMemo(() => groupLayersByParent(doc.layers), [doc.layers]);
  const placement = { parentId: selected.kind === "group" ? selected.id : selected.parentId };
  const siblings = children.get(selected.parentId) ?? [];
  const selectionAt = siblings.indexOf(selected);
  const overLimit = doc.layers.length >= MAX_LAYERS;
  function shift(direction: number) {
    edit((doc) => reorderLayer(doc, selected.id, { parentId: selected.parentId, index: selectionAt + direction }));
  }
  function layerMenu(layer: Layer): MenuItem[] {
    const ids = selectedIds.includes(layer.id) ? selectedIds : [layer.id];
    const many = ids.length > 1;
    const action = (name: LayerAction) => () => layerAction(name, ids);
    return [
      { text: label("编组", "Group layers"), icon: Group, keys: props.shortcut("groupLayers"), action: action("group"), disabled: overLimit },
      { text: label("解组", "Ungroup layers"), icon: Ungroup, keys: props.shortcut("ungroupLayers"), action: action("ungroup"),
        disabled: many ? !groupsOnly : layer.kind !== "group" },
      { text: label("移动图层", "Move layers"), icon: Move, keys: props.shortcut("tool.move"), action: props.moveTool }, null,
      { text: label("重命名", "Rename"), action: () => props.renameLayer(layer.id), keys: props.shortcut("renameLayer") },
      { text: label("复制图层", "Duplicate layer"), action: action("duplicate"), keys: props.shortcut("duplicateLayers"), disabled: overLimit },
      { text: label("向下合并", "Merge down"), action: () => edit((doc) => mergeDown(doc, layer.id)), keys: props.shortcut("merge") },
      ...(layer.kind === "raster" ? [{ text: label("剪贴蒙版", "Clipping mask"), keys: props.shortcut("clipping"),
        checked: Boolean(layer.clippingMask), action: () => edit((doc) => toggleClippingMask(doc, layer.id), label("剪贴蒙版", "Clipping mask")) }] : []),
      ...(layer.kind === "group" && !layer.parentId ? [{ text: label("装备槽", "Equipment slot"),
        checked: layer.groupMode === "slot", action: () => edit((doc) => setGroupMode(doc, layer.id, layer.groupMode === "slot" ? "normal" : "slot"),
          label("切换装备槽", "Toggle equipment slot")) }] : []),
      ...(layer.kind !== "reference" ? [{ text: label("实时图层特效", "Live layer effects"), action: () => props.openFx(layer.id) }] : []),
      { text: label("删除图层", "Delete layer"), action: action("delete"), disabled: doc.layers.length === 1 },
      ...(layer.parentId ? [{ text: label("移到顶层", "Move to root"), action: () => edit((doc) => reorderLayer(doc, layer.id, { parentId: null })) }] : []),
    ];
  }
  const layerSort = usePointerSort("y", (from, { key, fraction }) => {
    const moving = selectedIds.includes(from) ? selectedIds : [from];
    if (!selectedIds.includes(from)) selectLayer(from);
    edit((doc) => dropLayers(doc, moving, key, fraction), label("移动图层顺序", "Reorder layers"));
  });
  function rows(parent: LayerId | null, depth: number): ReactNode[] {
    return [...(children.get(parent) ?? [])].reverse().flatMap((layer) => {
      if (matches && !matches.has(layer.id)) return [];
      const index = doc.layers.indexOf(layer);
      const celId = doc.frames[frame].cels[layer.id];
      const pixels = celId ? doc.celStore.get(celId) : undefined;
      const visible = isLayerEffectivelyVisible(doc.layers, index);
      const renaming = props.renamingLayer === layer.id;
      const position = layerSort.active?.target === layer.id ? layerSort.active.fraction : undefined;
      const drop = position == null ? "" : layer.kind === "group" && position > .25 && position < .75
        ? " layer-drop" : position < .5 ? " layer-before" : " layer-after";
      const row = <div key={layer.id} className={"layer-row" + (selectedIds.includes(layer.id) ? " selected" : "") + (layer.id === selected.id ? " current" : "")
        + (visible ? "" : " hidden-layer") + drop}
        data-sort-key={layer.id} data-selected={selectedIds.includes(layer.id)} style={{ paddingInlineStart: 3 + depth * 10 }} onContextMenu={(event) => {
          event.preventDefault(); if (!selectedIds.includes(layer.id)) selectLayer(layer.id); showMenu({ x: event.clientX, y: event.clientY }, layerMenu(layer));
        }}>
        <IconButton icon={layer.visible ? Eye : EyeOff} title={(layer.visible ? label("隐藏 ", "Hide ") : label("显示 ", "Show ")) + layer.name}
          click={(event) => event.altKey ? solo(layer.id) : edit((doc) => updateLayer(doc, layer.id, { visible: !layer.visible }))} />
        {layer.kind === "group" && <IconButton icon={layer.collapsed && !reveal.includes(layer) ? ChevronRight : ChevronDown}
          title={(layer.collapsed && !reveal.includes(layer) ? label("展开 ", "Expand ") : label("收起 ", "Collapse ")) + layer.name}
          click={() => layer.collapsed && reveal.includes(layer) ? selectLayer(layer.id)
            : edit((doc) => updateLayer(doc, layer.id, { collapsed: !layer.collapsed }))} />}
        <button type="button" className={renaming ? "layer-select renaming" : "layer-select"} aria-current={layer.id === selected.id} title={layer.name}
          onPointerDown={(event) => { if (!filter) layerSort.start(event, layer.id); }}
          onClick={(event) => selectLayer(layer.id, event.ctrlKey || event.metaKey, event.shiftKey, order)} onDoubleClick={() => props.renameLayer(layer.id)}>
          <span className="layer-thumb checker checker-slate">
            {layer.kind === "group" ? layer.groupMode === "slot" ? <Shirt size={14} /> : layer.collapsed ? <Folder size={14} /> : <FolderOpen size={14} />
              : layer.kind === "reference" ? <Image size={14} />
                : layer.kind === "tilemap" ? <Grid3X3 size={14} />
                : <Artwork width={doc.width} height={doc.height} pixels={pixels ?? null} maxSide={26} />}</span>
          {layer.clippingMask && <CornerDownRight className="layer-mark" size={12} aria-label={label("剪贴蒙版", "Clipping mask")} />}
          {!renaming && <span className="layer-name">{layer.name}</span>}</button>
        {renaming && <LayerNameInput layer={layer} order={order} edit={edit} renameLayer={props.renameLayer} />}
        {Boolean(layer.liveFx?.length) && <IconButton icon={Sparkles} className="layer-mark"
          title={label("实时图层特效 · ", "Live effects · ") + layer.name} active={layer.liveFx!.some(({ enabled }) => enabled)}
          click={() => props.openFx(layer.id)} />}
        {layer.kind === "raster" && <IconButton icon={Grid2X2} title={"Alpha Lock · " + layer.name} active={layer.alphaLock}
          click={() => edit((doc) => updateLayer(doc, layer.id, { alphaLock: !layer.alphaLock }))} />}
        <IconButton icon={layer.locked ? Lock : LockOpen} title={(layer.locked ? label("解锁 ", "Unlock ") : label("锁定 ", "Lock ")) + layer.name} active={layer.locked}
          click={() => edit((doc) => updateLayer(doc, layer.id, { locked: !layer.locked }))} />
      </div>;
      return layer.kind === "group" && (!layer.collapsed || matches || reveal.includes(layer)) ? [row, ...rows(layer.id, depth + 1)] : [row];
    });
  }
  const ref = selected.refImage;
  return <section className="inspector-card layers-card">
    <header><h2><Layers />{label("图层", "Layers")}</h2><span className="spacer" />
      <IconButton icon={Search} title={label("搜索图层", "Search layers")} active={search !== null}
        click={() => setSearch(search === null ? "" : null)} />
      <IconButton icon={Pin} className="layer-pin" title={label("固定图层面板", "Pin layers")} active={layout.pinned}
        click={() => adjust({ pinned: !layout.pinned })} />
      <IconButton icon={layout.maximize ? Minimize2 : Maximize2} title={layout.maximize ? label("还原图层面板", "Restore layers") : label("最大化图层面板", "Maximize layers")}
        click={() => adjust({ maximize: !layout.maximize })} />
      <IconButton icon={Plus} title={[label("新建图层", "New layer"), props.shortcut("layer")].filter(Boolean).join(" · ")}
        disabled={overLimit} click={() => edit((doc) => addLayer(doc, label("新建图层", "New layer"), placement))} />
      <IconButton icon={Folder} title={label("新建图层组", "New layer group")} disabled={overLimit} click={() => edit((doc) => addGroup(doc, label("新建图层组", "New group"), placement))} />
      <IconButton icon={ImagePlus} title={label("导入参考图层", "Import reference layer")} disabled={overLimit} click={() => source.current?.click()} />
      <IconButton icon={Ellipsis} title={label("图层菜单", "Layer menu")} click={(event) => showMenu(event.currentTarget, [
        ...layerMenu(selected), null,
        { text: label("固定图层面板", "Pin layers"), checked: layout.pinned, action: () => adjust({ pinned: !layout.pinned }) },
        { text: label("合并可见图层", "Merge visible layers"), action: () => edit((doc) => mergeVisible(doc, label("合并可见图层", "Merged layers"))) },
        { text: label("拼合图像", "Flatten image"), action: () => edit((doc) => flattenAll(doc, label("拼合图像", "Flattened image"))) },
      ])} /></header>
    {search !== null && <div className="layer-search">
      <SearchField autoFocus ariaLabel={label("按名称搜索图层", "Find layer by name")} placeholder={label("搜索图层…", "Find layer…")}
        value={search} onChange={setSearch} onClose={() => setSearch(null)} onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") setSearch(null);
          const match = order.find((id) => doc.layers.some((node) => node.id === id && node.name.toLowerCase().includes(filter)));
          if (e.key === "Enter" && match) { selectLayer(match); setSearch(null); }
        }} />
    </div>}
    {multi && <div className="layer-batch">
      <span>{selectedIds.length} {label("层", "layers")}</span>
      <IconButton icon={groupsOnly ? Ungroup : Group} title={groupsOnly ? label("解组", "Ungroup layers") : label("编组", "Group layers")}
        click={() => layerAction(groupsOnly ? "ungroup" : "group")} />
      <IconButton icon={Move} title={label("移动所选图层", "Move selected")} click={props.moveTool} />
      <IconButton icon={Copy} title={label("复制所选图层", "Duplicate selected")} click={() => layerAction("duplicate")} />
      <IconButton icon={roots.every((node) => node.visible) ? EyeOff : Eye} title={label("显示或隐藏所选图层", "Toggle selected visibility")} click={() => layerAction("visible")} />
      <IconButton icon={roots.every((node) => node.locked) ? LockOpen : Lock} title={label("锁定或解锁所选图层", "Toggle selected locks")} click={() => layerAction("locked")} />
      <IconButton icon={Trash2} title={label("删除所选图层", "Delete selected")} click={() => layerAction("delete")} />
    </div>}
    <div className="layer-list" ref={list} data-sort-list onClickCapture={layerSort.guardClick}>
      {rows(null, 0)}
      {matches?.size === 0 && <span className="empty-layers">{label("没有匹配的图层", "No matching layers")}</span>}
    </div>
    {!multi && <div className="layer-controls">
      <div className="layer-order"><span>{label("混合", "Blend")}</span>
        <VisualSelect size="xs" ariaLabel={label("图层混合模式", "Layer blend mode")} value={selected.blendMode}
          options={[
            { value: "normal", label: label(...modes.normal), group: label("常规", "Normal") },
            { value: "multiply", label: label(...modes.multiply), group: label("变暗", "Darken") },
            { value: "darken", label: label(...modes.darken), group: label("变暗", "Darken") },
            { value: "colorBurn", label: label(...modes.colorBurn), group: label("变暗", "Darken") },
            { value: "screen", label: label(...modes.screen), group: label("变亮", "Lighten") },
            { value: "add", label: label(...modes.add), group: label("变亮", "Lighten") },
            { value: "lighten", label: label(...modes.lighten), group: label("变亮", "Lighten") },
            { value: "colorDodge", label: label(...modes.colorDodge), group: label("变亮", "Lighten") },
            { value: "overlay", label: label(...modes.overlay), group: label("对比", "Contrast") },
            { value: "softLight", label: label(...modes.softLight), group: label("对比", "Contrast") },
            { value: "color", label: label(...modes.color), group: label("色彩", "Color") },
            { value: "luminosity", label: label(...modes.luminosity), group: label("色彩", "Color") },
          ]}
          onChange={(blendMode) => edit((doc) => updateLayer(doc, selected.id, { blendMode }))} />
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
          <button type="button" className="pp-panel-btn" style={{ flex: 1 }} onClick={() => edit((doc) => placeReferenceLayer(doc, selected.id, "top"))}>{label("置顶", "Bring to top")}</button>
          <button type="button" className="pp-panel-btn" style={{ flex: 1 }} onClick={() => edit((doc) => placeReferenceLayer(doc, selected.id, "bottom"))}>{label("置底", "Send to bottom")}</button>
        </div>
      </details>}
    </div>}
    <input type="file" ref={source} accept="image/png,image/jpeg" hidden onChange={(event) => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) props.importReference(file);
    }} />
  </section>;
}

export function Inspector(props: PanelProps) {
  const { doc, frame, pixels, variant, blankPreview, valueCheck, themeChecker, tab, selectTab, locale } = props;
  const { layout, adjust } = props;
  const maximized = tab === "paint" && layout.maximize;
  const pinned = layout.pinned || maximized;
  const [pickerTarget, setPickerTarget] = useState<ColorPickerTarget>("foreground");
  const foregroundRamp = useRampAnchor(props.fg);
  const backgroundRamp = useRampAnchor(props.bg);
  const [rampTrigger, setRampTrigger] = useState<HTMLButtonElement | null>(null);
  const closeRamp = useCallback(() => setRampTrigger(null), []);
  const openRamp = (button: HTMLButtonElement) => setRampTrigger((current) => current === button ? null : button);
  const rampAnchor = pickerTarget === "foreground" ? foregroundRamp : backgroundRamp;
  const [dollCollapsed, setDollCollapsed] = useState(false);
  const colorsRef = useRef<HTMLDivElement>(null);
  const [colorsMore, setColorsMore] = useState(false);
  useEffect(() => {
    const el = colorsRef.current;
    if (!el || tab !== "paint") { setColorsMore(false); return; }
    const check = () => setColorsMore(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
    const ro = new ResizeObserver(check);
    const observeChildren = () => {
      ro.disconnect();
      ro.observe(el);
      for (const child of el.children) ro.observe(child);
      check();
    };
    const mo = new MutationObserver(observeChildren);
    mo.observe(el, { childList: true });
    observeChildren();
    el.addEventListener("scroll", check, { passive: true });
    return () => { mo.disconnect(); ro.disconnect(); el.removeEventListener("scroll", check); };
  }, [tab, pinned, maximized, layout.hidePicker, layout.hidePalette, props.paintReady, doc.palette.length]);
  const tabs = [
    { value: "paint" as const, label: t("inspector.drawing"), icon: <Paintbrush size={12} /> },
    { value: "engine" as const, label: t("inspector.engine"), icon: <Gamepad2 size={12} /> },
    { value: "tile" as const, label: t("inspector.tiles"), icon: <Grid2X2 size={12} /> },
    { value: "light" as const, label: t("inspector.lighting"), icon: <Sun size={12} /> },
  ];
  return <aside className={"inspector" + (maximized ? " layers-maximized" : "")} aria-label={label("检查器", "Inspector")}>
    <LayoutHandle size="width" title={label("调整侧栏宽度", "Resize sidebar")} layout={layout} adjust={adjust} />
    <Preview agentJob={props.agentJob} layout={layout} adjust={adjust} frameCache={props.frameCache} doc={doc} frame={frame} pixels={pixels} variant={variant} blankPreview={blankPreview} valueCheck={valueCheck} themeChecker={themeChecker} />
    <SegmentedControl className="inspector-tabs" fullWidth size="md" ariaLabel={label("检查器分页", "Inspector tabs")} value={tab} options={tabs} onChange={selectTab} />
    <div className={"inspector-content" + (tab === "paint" && pinned ? " layers-pinned" : "")}
      data-auto-layers={!maximized && !layout.layers || undefined} role="tabpanel" id="inspector-panel">
      <div key={tab} className="inspector-pane">
      {tab === "paint" && <>
        <div ref={colorsRef} className="inspector-colors" data-scroll-more={colorsMore || undefined}>
        {props.paintReady && <Suspense fallback={null}><LazyInlineColorPicker foreground={props.fg} background={props.bg} target={pickerTarget}
          collapsed={layout.hidePicker} recentColors={props.recentColors} onCollapsedChange={(hidePicker) => adjust({ hidePicker })} onTargetChange={setPickerTarget}
          anchor={rampAnchor} openRamp={openRamp}
          favorites={props.favorites} favorite={props.favorite}
          onColorChange={(target, hex, remember) => props.choose(hex, target === "background", remember)} onAddRamp={props.addRamp}
          onOpenFullPicker={(target) => props.openColor(target === "background")} locale={locale} /></Suspense>}
        <PaletteCard {...props} openRamp={openRamp} rampOpen={!!rampTrigger} />
        <ColorRamp trigger={rampTrigger} dismiss={closeRamp} anchor={rampAnchor} secondary={pickerTarget === "background"}
          fg={props.fg} bg={props.bg} choose={props.choose} addRamp={props.addRamp}
          setShadingRamp={props.setShadingRamp} setGradientRamp={props.setGradientRamp} />
        </div>
        {pinned && !maximized && <LayoutHandle size="layers" layout={layout} adjust={adjust} title={label("调整图层面板高度", "Resize layers")} />}
        <LayersCard {...props} />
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
    </div>
  </aside>;
}
