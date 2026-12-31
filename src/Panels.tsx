import { memo, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useToolbarPages } from "./components/ui/useToolbarPages";
import { bindAnchoredPanel, usePopupPresence } from "./components/ui/anchoredPanel";
import { useToolbarMotion } from "./components/ui/useToolbarMotion";
import { createPortal } from "react-dom";
import { PanelBoundary, retryableLazy as lazy } from "./components/PanelBoundary";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";
import {
  ArrowDown, ArrowLeftRight, ArrowUp, Blend, Check, ChevronDown, ChevronLeft, ChevronRight, Circle, Crosshair, Ellipsis, Eraser,
  Eye, EyeOff, Focus, Folder, FolderOpen, Gamepad2, Grid2X2, Hand, ImagePlus, Layers, Link2, Lock, LockOpen, Minus,
  PaintBucket, Paintbrush, Pause, PenTool, Pencil, Pipette, Play, Plus, Scan, Shuffle, Slash,
  Square, Sun, WandSparkles, Grip, Lasso, SlidersHorizontal, Image, Sparkles, Grid3X3,
  CornerDownRight, Shirt, X, Wind, ListVideo, Move, Group, Ungroup, Copy, Trash2, Search, Maximize2, Minimize2, Pin, Undo2,
  Contrast, Spline, SprayCan, Stamp, SwatchBook, Type,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  CollapseChevron, CollapsibleSection, FillSlider, ScrubNumber, SegmentedControl, ToggleChip, VisualSelect,
} from "./components/ui/Controls";
import type { VisualSelectOption } from "./components/ui/Controls";
import { BrushDotGlyph, DitherGlyph, ShapeModeGlyph } from "./components/ui/PixelGlyphs";
import { Artwork, decodeLocalImage, downloadBlob, downloadPng } from "./Artwork";
import type { ViewActions } from "./Drawing";
import { useAgentDisplay, useAgentFrame } from "./components/AgentDrawing";
import "./components/agentInspector.css";
import type { AgentDrawing } from "./core/agentDrawing";
import { SelectionControls } from "./components/SelectionControls";
import type { SelectionControlsProps } from "./components/SelectionControls";
import { BrushPresets } from "./components/BrushPresets";
import { MaterialTools } from "./components/MaterialTools";
import type { MaterialControls } from "./core/materialControls";
import { defaultBrushForTool, isFreehand } from "./core/drawing/brushPresets";
import type { BrushSettings, BrushLibrary } from "./core/drawing/brushPresets";
import type { CapturedCustomBrush } from "./core/drawing/customBrush";
import { hasBrush, type ToolContext } from "./core/drawing/toolContext";
import type { TilemapPaletteView } from "./core/tiles/palette";
import { SCALES } from "./Drawing";
import { cycleTool, familyModes, isSelectionTool, toolFamily, toolName, TOOLS } from "./shortcuts";
import type { ShortcutId, Tool, ToolFamily } from "./shortcuts";
import { IconButton, label, SearchField, usePointerSort } from "./ui";
import type { MenuItem, OpenMenu } from "./ui";
import type { AnnotationMode } from "./components/MetadataOverlay";
import type { EnginePanelProps } from "./components/EnginePanel";
import type { ColorPickerTarget } from "./components/InlineColorPicker";
import { useRampAnchor, type RampAnchor } from "./components/useRampAnchor";
import { ColorRamp } from "./components/ColorRamp";
import type { PickerOptions } from "./core/palette/eyedropper";
import type { PaperDollChange } from "./components/PaperDollPanel";
import { t } from "./core/i18n";
import type { ControlBarPosition, Locale } from "./core/settings";
import { compositeFrame } from "./core/compositor";
import { startPlayback } from "./core/timeline/playback";
import { createLivePreviewPlan, previewStepForFrame, type PreviewOccurrence } from "./core/timeline/livePreview";
import { getCelId } from "./core/timeline/ops";
import { PALETTE_PRESETS } from "./core/palette/presets";
import { parseColor, formatColor } from "./core/palette/color";
import { tryCreatePaletteStrip, tryImportPaletteText, tryParsePaletteStrip, trySerializeGpl, trySerializeHex, trySerializePal } from "./core/palette/formats";
import { appendUniqueColors, applyExtractedPalette, tryRemovePaletteColor, removeUnusedColors, tryReorderPaletteColor, sortPalette } from "./core/palette/ops";
import { removePaletteVariant } from "./core/palette/swap";
import {
  isLayerEffectivelyVisible,
  canTransformReference, tryPlaceReferenceLayer, tryReorderLayer, trySetGroupMode, tryTransformReferenceLayer, tryUpdateLayer,
} from "./core/layers";
import type { Result } from "./core/errors";
import type { ValidationResult } from "./core/validation";
import { tryDropLayers, layerRoots } from "./core/layers/multi";
import { layerCommandState } from "./core/layers/layerList";
import type { LayerCommand, LayerListState, LayerListView } from "./core/layers/layerList";
import type { LayerAction } from "./core/layers/multi";
import type { MoveOptions } from "./core/layers/move";
import { LayoutHandle } from "./components/WorkspaceLayout";
import type { LayoutControls } from "./components/WorkspaceLayout";
import type { InspectorPositions, InspectorTab } from "./core/inspector";
import { layerAncestors } from "./core/layers/tree";
import { rasterCelAccess } from "./core/selection/rasterTargets";
import type { BlendMode, Layer, LayerId, PixelDocument, Pixels } from "./core/types";
import { MAX_LAYERS, TILE_INDEX_MASK } from "./core/types";

export const toolIcons: Record<Tool, LucideIcon> = {
  pencil: Pencil, brush: Paintbrush, eraser: Eraser, dither: Grip, shade: Blend, fill: PaintBucket, picker: Pipette,
  line: Slash, rect: Square, ellipse: Circle, select: Scan, lasso: Lasso, wand: WandSparkles, move: Move, hand: Hand, metadata: Crosshair,
  text: Type, stamp: Stamp, gradient: Contrast, bezier: Spline, spray: SprayCan, jumble: Shuffle,
};
const LazyEngine = lazy(() => import("./components/EnginePanel").then(({ EnginePanel }) => ({ default: EnginePanel })));
const LazyPaperDoll = lazy(() => import("./components/PaperDollPanel"));
const LazyInlineColorPicker = lazy(() => import("./components/InlineColorPicker"));
const annotationNames: Record<AnnotationMode, readonly [string, string]> = {
  pivot: ["锚点", "Pivot"], slice9: ["九宫格", "Nine-slice"], hitbox: ["攻击框", "Hitbox"], hurtbox: ["受击框", "Hurtbox"],
  collider: ["碰撞框", "Collider"], trigger: ["触发区", "Trigger"], socket: ["挂点", "Socket"],
};

// Memoized so App re-renders from unrelated state (such as a stroke draft) skip the rail.
export const ToolRail = memo(function ToolRail({ tool, fg, bg, modeFor, activate, select, color, swap, shortcut, showMenu, menuCommand, hasStamp }: {
  locale: Locale; // Invalidate memoized tool labels when the status bar switches languages.
  tool: Tool; fg: string; bg: string; modeFor: (family: ToolFamily) => Tool; activate: (family: ToolFamily) => void;
  select: (tool: Tool) => void; color: (secondary: boolean) => void; swap: () => void;
  shortcut: (id: ShortcutId) => string; showMenu: OpenMenu; menuCommand?: string; hasStamp: boolean;
}) {
  const pickLayerKey = shortcut("holdLayerPick");
  function slot(name: ToolFamily) {
    const modes = familyModes(name);
    const grouped = modes.length > 1;
    const current = modeFor(name);
    const Icon = toolIcons[current];
    const active = toolFamily(tool) === name;
    const expanded = menuCommand === "tool." + name;
    const title = toolName(current);
    const keys = shortcut(`tool.${current}`);
    const other = grouped ? cycleTool(current, hasStamp) : undefined;
    const hint = name === "move" && pickLayerKey ? label(`按住 ${pickLayerKey} 点击像素，只选层不移动`, `Hold ${pickLayerKey} and click to pick a layer without moving it`)
      : other === undefined ? undefined
      : active ? label(`再点选${toolName(other)}，右键展开`, `Click again for ${toolName(other)} or right-click for options`)
        : label(`右键可选${toolName(other)}`, `Right-click for ${toolName(other)}`);
    const group = modes.map(toolName).join(" / ");
    const disclosure = label(`展开工具组 ${group}`, `Show tools ${group}`);
    function open(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) {
      if (!grouped) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus({ preventScroll: true });
      showMenu(event.currentTarget, modes.map((mode) => ({
        commandId: "tool." + mode, text: toolName(mode), icon: toolIcons[mode], checked: tool === mode,
        keys: shortcut(`tool.${mode}`), action: () => select(mode),
      })));
    }
    function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (event.key === "ArrowDown" || event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) open(event);
    }
    return <div key={name} data-family={name} className={"tool-slot" + (grouped ? " tool-family" : "")
      + (name === "line" || name === "move" ? " tool-group-start" : "")}>
      <button type="button" className="icon-button tool" data-tool={current} aria-pressed={active}
        aria-label={[title, keys].filter(Boolean).join(" · ")} aria-description={hint}
        aria-keyshortcuts={grouped ? "ArrowDown Shift+F10" : undefined}
        data-tip={[title, hint].filter(Boolean).join(" · ")} data-tip-keys={keys || undefined}
        onClick={() => activate(name)} onContextMenu={open} onKeyDown={onKeyDown}>
        <Icon aria-hidden />
      </button>
      {grouped && <button type="button" className="tool-disclosure" aria-label={disclosure} data-tip={disclosure}
        aria-haspopup="menu" aria-expanded={expanded} onClick={open} onContextMenu={open} onKeyDown={onKeyDown} />}
    </div>;
  }
  return <aside className="rail" aria-label={label("绘制工具", "Drawing tools")}>
    <div className="rail-tools">{(Object.keys(TOOLS) as ToolFamily[]).map(slot)}</div>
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
});

type ControlsProps = SelectionControlsProps & {
  context: ToolContext;
  fg: string; bg: string; swapColors: () => void;
  material?: MaterialControls;
  materialPanelOpen: boolean;
  move: MoveOptions; setMove: (next: MoveOptions) => void; moveCount: number; frameCount: number;
  moveSelectedOnly: boolean; onMoveAuto: (auto: boolean) => void;
  picker: PickerOptions; skinPicker: boolean; changePicker: (patch: Partial<PickerOptions>) => void;
  library: BrushLibrary; setLibrary: (next: BrushLibrary) => void;
  tool: Tool; brush: BrushSettings; changeBrush: (patch: Partial<BrushSettings>) => void;
  customPattern: () => void; editRamp: () => void;
  mode: AnnotationMode; annotationName: string; hold: boolean; onMode: (mode: AnnotationMode) => void;
  onName: (name: string) => void; onHold: (hold: boolean) => void;
  zoom: number; view: ViewActions | null; showMenu: OpenMenu;
  onTool: (tool: Tool) => void; onManageBrushes: () => void; onCaptureBrush: () => void; stampLibraryOpen: boolean;
  onText: () => void; stamp: CapturedCustomBrush | null; takingStamp: boolean; captureLabel: string; shortcut: (id: ShortcutId) => string;
  dock: ControlBarPosition;
};

function ToolNumber({ label: text, value, min, max, change, prefix, unit, resetValue }: {
  label: string; value: number; min: number; max: number; change: (value: number) => void; prefix?: ReactNode; unit?: string; resetValue?: number;
}) {
  return <ScrubNumber compact className="tool-number" resetValue={resetValue} label={text} ariaLabel={text}
    prefix={prefix} unit={unit} value={value} min={min} max={max} onChange={change} />;
}

function ToolFields({ vertical, children }: { vertical: boolean; children: ReactNode }) {
  // Groups with display: contents contribute their children as horizontal controls.
  const { row, edges, page } = useToolbarPages(
    ":scope > *, :scope > :is(.control-pair, .control-transform-group, .selection-numbers) > *", vertical);
  const fields = <div ref={row} className="control-fields" tabIndex={-1}>{children}</div>;
  if (vertical) return fields;
  return <div className="control-pages">
    {edges.overflow && <IconButton icon={ChevronLeft} title={label("上一组工具属性", "Previous tool options")}
      disabled={edges.start} click={() => page(-1)} />}
    {fields}
    {edges.overflow && <IconButton icon={ChevronRight} title={label("下一组工具属性", "More tool options")}
      disabled={edges.end} click={() => page(1)} />}
  </div>;
}

function TileFields({ tool, tiles }: { tool: Tool; tiles: TilemapPaletteView }) {
  const { stamp, mode } = tiles;
  if (tool === "picker") return <span>{label("点击地图取瓦片", "Pick a map tile")}</span>;
  if (mode === "pixel") return <>
    <span>{tool === "eraser" ? label("擦除瓦片像素", "Erase tile pixels") : label("原地改像素", "Edit tile pixels")}</span>
    <span>{tiles.onlyCell ? label("1 px · 仅此格", "1 px · This cell") : label("1 px · 同步所有副本", "1 px · All copies")}</span>
  </>;
  if (mode === "terrain") return <span>{tool === "eraser" ? label("擦除地形", "Erase terrain") : label("地形刷", "Terrain brush")}</span>;
  if (tool === "eraser") return <span>{label("擦除瓦片", "Erase tiles")}</span>;
  if (!stamp) return <span>{label("请选择当前层的瓦片", "Select a tile for this layer")}</span>;
  const index = stamp.cells[0] & TILE_INDEX_MASK;
  const multi = stamp.width * stamp.height > 1;
  const tile = index ? label(`瓦片 #${index}`, `Tile #${index}`) : label("空瓦片", "Empty tile");
  if (tool === "fill") return <>
    <span>{multi ? label("首格", "First cell") + " · " : ""}{tile}</span>
    <span data-tip={label("仅填充上下左右相连、编号和朝向相同的瓦片", "Fill edge-connected tiles with the same ID and orientation")}>
      {label("同向同编号 · 四向连通", "Same ID and orientation · 4-way")}
    </span>
  </>;
  return <><span>{label("贴图刷", "Stamp tiles")}</span><span>{multi ? `${stamp.width}×${stamp.height}` : tile}</span></>;
}

// Memoized so App re-renders from unrelated state (such as a stroke draft) skip the controls.
export const ToolControls = memo(function ToolControls(props: ControlsProps) {
  const { tool, brush, changeBrush, floating, zoom, showMenu, view, dock } = props;
  const { tiles, size } = props.context;
  const vertical = dock === "left" || dock === "right";
  const toolbar = useToolbarMotion(vertical);
  const selectAlign = dock === "right" ? "right" : "left";
  if (props.takingStamp) return <section ref={toolbar} className={`controls stamp-taking${vertical ? " is-vertical" : " is-horizontal"}`}
    data-dock={dock} aria-label={label("框选印章", "Capture stamp")}>
    <span role="status"><Stamp size={14} />{label("拖框取印章", "Drag to capture")}</span>
    <button type="button" className="pp-chip" onClick={props.onCaptureBrush}>{label("取消", "Cancel")}</button>
  </section>;
  const ToolIcon = floating ? Focus : tiles && tool !== "picker" && tool !== "eraser" && !(tool === "fill" && tiles.mode === "stamp")
    ? Grid2X2 : toolIcons[tool];
  const modes = familyModes(tool);
  const selectTool = isSelectionTool(tool);
  // Navigating or making a selection leaves the active paint channel intact.
  const material = !floating && !tiles && (hasBrush(tool) || tool === "fill" || tool === "text")
    ? props.material : undefined;
  const normal = material?.channel === "normal";
  const presets = isFreehand(tool) && <BrushPresets key={tool} tool={tool} library={props.library}
    setLibrary={props.setLibrary} select={props.onTool} />;
  const fill = !tiles && (tool === "fill" || tool === "wand");
  const replace = tool === "shade" && brush.shadeMode === "replace";
  const brushOrEraser = tool === "brush" || tool === "eraser";
  const soft = brushOrEraser && (!material || material.channel === "diffuse");
  const showShape = brush.width > 2 && (brushOrEraser || tool === "pencil" || tool === "line" || replace);
  const precise = brush.width === 1 && (tool === "pencil" || tool === "eraser");
  const densityPressure = (tool === "dither" && brush.pattern.kind.startsWith("bayer")) || tool === "spray" || tool === "jumble";
  const sizePressure = size === "sprayRadius" ? brush.sprayRadius > 2
    : brush.width > 1 && (brushOrEraser || tool === "pencil" || tool === "dither" || replace);
  const pressure = (brush.pressure === "size" && !sizePressure) || (brush.pressure === "density" && !densityPressure) ? "off" : brush.pressure;
  const dynamics = brushOrEraser && sizePressure;
  const stabilizers = [
    { value: "off", label: label("稳定关", "Smoothing off") },
    { value: "low", label: label("稳定低", "Smooth low") },
    { value: "medium", label: label("稳定中", "Smooth medium") },
    { value: "high", label: label("稳定高", "Smooth high") },
  ] as const;
  const keyTitle = (name: string, id: ShortcutId) => [name, props.shortcut(id)].filter(Boolean).join(" · ");
  const ditherPatternOptions: VisualSelectOption<BrushSettings["pattern"]["kind"]>[] = [
    { value: "bayer2", label: "Bayer 2×2", icon: <DitherGlyph kind="bayer2" /> },
    { value: "bayer4", label: "Bayer 4×4", icon: <DitherGlyph kind="bayer4" /> },
    { value: "bayer8", label: "Bayer 8×8", icon: <DitherGlyph kind="bayer8" /> },
    { value: "checker", label: label("棋盘", "Checker"), icon: <DitherGlyph kind="checker" /> },
    { value: "diagonal", label: label("斜线", "Diagonal"), icon: <DitherGlyph kind="diagonal" /> },
    { value: "vertical", label: label("竖纹", "Vertical"), icon: <DitherGlyph kind="vertical" /> },
    { value: "custom", label: label("自定义…", "Custom…"), icon: <DitherGlyph kind="custom" />, allowReselect: true },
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
      if (mode === "density" ? !densityPressure : !sizePressure) return [];
      const name = mode === "density" ? label("密度", "Density")
        : size === "sprayRadius" ? label("半径", "Radius") : label("笔宽", "Size");
      return (Object.keys(curves) as (keyof typeof curves)[]).map((curve) => ({
        value: mode + curve, label: name + " · " + curves[curve], icon: <PenTool size={12} />,
        pressure: mode, pressureCurve: curve,
      }));
    }),
  ];
  const pressureValue = pressure === "off" ? pressure : pressure + brush.pressureCurve;
  function selectPressure(value: string) {
    const next = pressureOptions.find((option) => option.value === value);
    if (next) changeBrush({ pressure: next.pressure, pressureCurve: next.pressureCurve });
  }

  return <section ref={toolbar}
    className={`controls${vertical ? " is-vertical" : " is-horizontal"}`}
    data-dock={dock} data-selection={selectTool || !!floating || undefined} data-transform={!!floating || undefined}
    data-brush={!floating && !tiles && (isFreehand(tool) || tool === "stamp") || undefined} data-pressure={pressure} data-region={!floating && fill ? tool : undefined}
    data-tile-mode={tiles?.mode} data-material={material?.channel}
    aria-label={label("工具属性", "Tool properties")}
  >
    <div className="controls-head">
      <span className="controls-tool-badge" aria-hidden="true">
        <ToolIcon className="tool-current" aria-hidden />
      </span>
      {!floating && !tiles && modes.length > 1
        ? <VisualSelect size="sm" align={selectAlign} className="controls-tool-select" ariaLabel={label("工具子模式", "Tool mode")} value={tool}
            focusAfterSelect="canvas"
            options={modes.map((mode) => ({ value: mode, label: toolName(mode) }))}
            onChange={(next) => props.onTool(next as Tool)} />
        : vertical && <span className="controls-tool-title">{floating ? label("变换", "Transform") : tiles ? label("瓦片", "Tiles") : toolName(tool)}</span>}
    </div>
    {material && <MaterialTools material={material} panelOpen={props.materialPanelOpen} showMenu={showMenu} />}
    <ToolFields key={floating ? "transform" : tiles ? tool + tiles.mode : normal ? tool + "-normal" : tool} vertical={vertical}>
      {tiles && <TileFields tool={tool} tiles={tiles} />}
      {!floating && !tiles && <>
      {tool === "picker" && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("取色来源", "Sample source")} value={props.picker.source}
          options={[{ value: "visible", label: label("可见层", "Visible") }, { value: "layer", label: label("当前层", "Layer") }]}
          onChange={(source) => props.changePicker({ source })} />
        {props.skinPicker && <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("换皮取色", "Skin sampling")}
          value={props.picker.skin ?? "source"}
          options={[
            { value: "source", label: label("取源色", "Source"),
              title: label("取源色 · 取换皮前的颜色，保留色板映射", "Source · Sample before applying the skin to keep palette mappings") },
            { value: "display", label: label("取显示色", "Display"),
              title: label("取显示色 · 直接取换皮后的颜色，补画可能不随换皮变化", "Display · Sample the skin color directly. New pixels may stay the same when switching skins.") },
          ]}
          onChange={(skin) => props.changePicker({ skin })} />}
        <ToggleChip icon={<Search size={12} />} label={label("放大镜", "Loupe")} checked={props.picker.loupe}
          onChange={(loupe) => props.changePicker({ loupe })} />
        <ToggleChip icon={<Lock size={12} />} label={label("保留透明度", "Keep alpha")}
          title={label("保留前景色或背景色原有的透明度", "Keep the current foreground or background alpha")}
          checked={props.picker.keepAlpha} onChange={(keepAlpha) => props.changePicker({ keepAlpha })} />
      </>}
      {tool === "move" && <>
        <span className="move-count">{props.moveSelectedOnly
          ? label(`仅移动所选 ${props.moveCount} 层`, `Move ${props.moveCount} selected`)
          : label(`${props.moveCount} 层`, `${props.moveCount} ${props.moveCount === 1 ? "layer" : "layers"}`)}</span>
        <ToggleChip label={label("自动选层", "Auto pick")} checked={!props.moveSelectedOnly && props.move.auto}
          onChange={props.onMoveAuto} />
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
      {!normal && presets}
      {size === "width" && <ToolNumber label={label("笔宽", "Size")} unit="px"
        prefix={<BrushDotGlyph shape={brush.shape} size={brush.width} />}
        value={brush.width} resetValue={defaultBrushForTool(tool).width} min={1} max={32} change={(width) => changeBrush({ width })} />}
      {normal && presets}
      {tool === "stamp" && <>
        <button type="button" className={"pp-chip stamp-library-trigger" + (props.stampLibraryOpen ? " is-on" : "")}
          aria-haspopup="dialog" aria-expanded={props.stampLibraryOpen} onClick={props.onManageBrushes}>
          {props.stamp ? <Artwork width={props.stamp.w} height={props.stamp.h} pixels={props.stamp.pixels}
            maxSide={32} className="stamp-loaded checker checker-slate" /> : <SwatchBook size={13} />}{label("印章库", "Stamp library")}
        </button>
        <button type="button" className="pp-chip stamp-capture" onClick={props.onCaptureBrush}
          data-tip={props.captureLabel} data-tip-keys={props.shortcut("captureBrush")}><Scan size={13} />
          {props.captureLabel}</button>
        {props.stamp && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("印章着色", "Stamp color")} value={brush.stampTint}
          options={[{ value: "original", label: label("原色", "Orig") }, { value: "fgTint", label: label("前景色", "FG") }]}
          onChange={(stampTint) => changeBrush({ stampTint })} />
        <ToolNumber label={label("间距", "Gap")} unit="px" value={brush.stampSpacing} min={1} max={64}
          change={(stampSpacing) => changeBrush({ stampSpacing })} />
        <ToggleChip icon={<Shuffle size={12} />} label={label("随机变换", "Random")} checked={brush.stampRandom}
          onChange={(stampRandom) => changeBrush({ stampRandom })} />
        </>}
      </>}
      {tool === "gradient" && <>
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("渐变形状", "Gradient shape")} value={brush.gradientKind}
          options={[{ value: "linear", label: label("线性", "Linear") }, { value: "radial", label: label("径向", "Radial") }]}
          onChange={(gradientKind) => changeBrush({ gradientKind })} />
        <VisualSelect size="sm" align={selectAlign} ariaLabel={label("渐变抖动", "Gradient dithering")} value={brush.gradientDither}
          options={gradientDitherOptions} onChange={(gradientDither) => changeBrush({ gradientDither })} />
        <ToolNumber label={label("中点", "Mid")} unit="%" value={brush.gradientMidpoint} min={1} max={99}
          change={(gradientMidpoint) => changeBrush({ gradientMidpoint })} />
        <button type="button" onClick={props.editRamp}>{label("自定义色带", "Custom ramp")}</button>
      </>}
      {tool === "bezier" && <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("曲线阶数", "Curve degree")} value={String(brush.curveDegree)}
        options={[{ value: "2", label: label("二次", "Quad") }, { value: "3", label: label("三次", "Cubic") }]}
        onChange={(val) => changeBrush({ curveDegree: val === "2" ? 2 : 3 })} />}
      {tool === "text" && <button type="button" onClick={props.onText}>{label("编辑文字", "Edit text")}</button>}
      {size === "sprayRadius" && <>
        <ToolNumber label={label("半径", "Radius")} unit="px" value={brush.sprayRadius} resetValue={4} min={2} max={32}
          change={(sprayRadius) => changeBrush({ sprayRadius })} />
        <ToolNumber label={label("密度", "Density")} unit="%" value={brush.sprayDensity} min={5} max={100}
          change={(sprayDensity) => changeBrush({ sprayDensity })} />
        {tool === "spray" && <button type="button" onClick={props.editRamp}>{label("自定义色带", "Custom ramp")}</button>}
      </>}
      {showShape &&
        <SegmentedControl className="brush-shape" size="xs" fullWidth={vertical} ariaLabel={label("笔刷形状", "Brush shape")} value={brush.shape}
          options={[
            { value: "square", icon: <BrushDotGlyph shape="square" size={brush.width} option />, title: label("方形笔刷", "Square brush") },
            { value: "circle", icon: <BrushDotGlyph shape="circle" size={brush.width} option />, title: label("圆形笔刷", "Circle brush") },
          ]}
          onChange={(shape) => changeBrush({ shape })} />}
      {soft && brush.width > 2 && <ToolNumber label={label("硬度", "Hardness")} unit="%" value={brush.hardness}
        min={0} max={100} resetValue={100} change={(hardness) => changeBrush({ hardness })} />}
      {soft && <ToolNumber label={tool === "eraser" ? label("擦除强度", "Strength") : label("不透明度", "Opacity")} unit="%"
        value={brush.opacity} min={0} max={100} resetValue={100} change={(opacity) => changeBrush({ opacity })} />}
      {tool === "line" && <ToggleChip
        icon={<Grid2X2 size={12} />}
        label={label("2:1 等距", "2:1 Iso")}
        title={label("锁定 2:1 等距斜率与正交轴（像素等距建筑专用）", "Lock to pixel-art 2:1 isometric slopes and orthogonal axes")}
        checked={Boolean(brush.isoLock)}
        onChange={(isoLock) => changeBrush({ isoLock })} />}
      {precise && <><ToggleChip
        icon={<Sparkles size={12} />}
        label={label("像素完美", "Pixel perfect")}
        title={label("消除 L 形多余拐点（仅 1px 笔宽可用）", "Remove extra L-corners (1px brush only)")}
        checked={brush.perfect}
        onChange={(perfect) => changeBrush({ perfect })} />
        <ToggleChip className="brush-clean" icon={<WandSparkles size={12} />} label={label("修线", "Clean")}
          title={label("智能修线 · 消除笔迹中多余的单像素毛刺（仅 1px）", "Clean up one-pixel spikes in this stroke (1px only)")}
          checked={brush.cleanup}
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
        <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("明暗模式", "Shading mode")} value={brush.shadeMode}
          options={[
            { value: "auto", label: vertical ? label("色相", "Hue") : label("色相偏移", "Hue shift"), title: label("色相偏移", "Hue shift") },
            { value: "ramp", label: label("色阶", "Ramp") },
            { value: "replace", label: label("替色", vertical ? "RGB" : "Replace"), title: label("局部替色", "Replace color") },
          ]}
          onChange={(shadeMode) => changeBrush({ shadeMode })} />
        {replace ? <button type="button" className="shade-replace-pair" onClick={props.swapColors}
          aria-label={label("交换前背景色", "Swap colors")}
          data-tip={[label("仅匹配相同 RGB，保留透明度", "Match RGB exactly and keep alpha"),
            keyTitle(label("交换前背景色", "Swap colors"), "swap")].join(" · ")}>
          <span style={{ backgroundColor: props.fg.slice(0, 7) }} />
          {label("前景 → 背景", "FG → BG")}
          <span style={{ backgroundColor: props.bg.slice(0, 7) }} />
        </button> : <SegmentedControl size="xs" fullWidth={vertical} ariaLabel={label("明暗方向", "Shading direction")} value={brush.shadeDirection}
          options={[{ value: "lighten", label: label("提亮", "Lighten") }, { value: "darken", label: label("压暗", "Darken") }]}
          onChange={(shadeDirection) => changeBrush({ shadeDirection })} />}
        {brush.shadeMode === "auto" ? <ToolNumber label={label("强度", "Str")} unit="%" value={brush.shadeStrength} min={1} max={100}
          change={(shadeStrength) => changeBrush({ shadeStrength })} /> : brush.shadeMode === "ramp" &&
          <button type="button" onClick={props.editRamp}>{label("自定义色带", "Custom ramp")}</button>}
      </>}
      {dynamics ? <button type="button" className={"pp-chip brush-dynamics" + (pressure !== "off" || brush.stabilizer !== "off" ? " is-on" : "")}
        aria-haspopup="menu" data-tip={label("笔迹稳定器与数位板压感", "Stroke stabilizer and pen pressure")}
        onClick={(e) => showMenu(e.currentTarget, [
          ...stabilizers.map(({ label: text, value }) => ({ text, checked: value === brush.stabilizer, action: () => changeBrush({ stabilizer: value }) })),
          null,
          ...pressureOptions.map(({ label: text, value }) => ({ text, checked: value === pressureValue, action: () => selectPressure(value) })),
        ])}><PenTool size={12} />{label("动态", "Dynamics")}<ChevronDown size={12} /></button>
        : isFreehand(tool) && <VisualSelect size="sm" align={selectAlign} ariaLabel={label("笔迹稳定器", "Stroke stabilizer")}
          value={brush.stabilizer} options={stabilizers} onChange={(stabilizer) => changeBrush({ stabilizer })} />}
      {!dynamics && (sizePressure || densityPressure) &&
        <VisualSelect size="sm" align={selectAlign} className="brush-pressure" ariaLabel={label("数位板压感", "Pen pressure")}
          value={pressureValue} options={pressureOptions} onChange={selectPressure} />}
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
      <button type="button" className="zoom-select mono" aria-haspopup="menu" data-tip={label("选择缩放比例", "Choose zoom")} onClick={(e) => showMenu(e.currentTarget, [
        { text: label("适应窗口", "Fit view"), keys: props.shortcut("fit"), action: () => view?.fit() },
        { text: label("实际像素 · 100%", "Actual pixels · 100%"), checked: zoom === 1, keys: props.shortcut("actual"), action: () => view?.scale(1) }, null,
        ...SCALES.filter((ratio) => ratio >= 0.25 && (ratio < 1 || [2, 4, 8, 16, 32].includes(ratio))).map((ratio) =>
          ({ text: ratio * 100 + "%", checked: zoom === ratio, action: () => view?.scale(ratio) })),
      ])}>{+(zoom * 100).toFixed(1)}%<ChevronDown /></button>
      <IconButton icon={Plus} title={label("放大", "Zoom in")} click={() => view?.step(1)} />
      <IconButton icon={Focus} title={keyTitle(label("适应窗口", "Fit view"), "fit")} click={() => view?.fit()} />
    </div>
  </section>;
});

// Inspector sections never read the live preview pixels, so the Inspector keeps
// rendering them unchanged while a stroke draft streams new frames.
type PaletteCardProps = Pick<PanelProps,
  "layout" | "adjust" | "locale" | "paintReady" | "recentColors" | "favorites" | "favorite"
  | "addRamp" | "setGradientRamp" | "setShadingRamp" | "openColor"
  | "doc" | "edit" | "error" | "fg" | "bg" | "variant" | "liveRecolor" | "setVariant" | "setLiveRecolor"
  | "choose" | "editColor" | "selectColor" | "editVariant" | "beginPaletteImport" | "showMenu"
> & {
  frameRef: { readonly current: number };
  pickerTarget: ColorPickerTarget;
  setPickerTarget: (target: ColorPickerTarget) => void;
  rampAnchor: RampAnchor;
};

type LayersCardProps = Pick<PanelProps,
  "layout" | "adjust" | "locale" | "shortcut" | "agentJob"
  | "doc" | "frame" | "layer" | "selectedIds" | "layerAction" | "layerList" | "layerListState"
  | "patchLayerList" | "layerCommands" | "runLayerCommand" | "appendLayer" | "moveTool"
  | "edit" | "error" | "selectLayer" | "openFx" | "renamingLayer" | "locatedLayer"
  | "renameLayer" | "importReference" | "solo" | "settleLayerEdit" | "showMenu" | "setOpacityDraft"
>;

type EditDoc = (apply: (doc: PixelDocument) => PixelDocument | Result<PixelDocument>, label?: string) => void;
type EditLayer = (apply: (doc: PixelDocument) => ValidationResult<PixelDocument>, label?: string) => void;

type PanelProps = LayoutControls & {
  scrollPositions: InspectorPositions;
  agentJob?: AgentDrawing;
  selectedIds: LayerId[]; layerAction: (action: LayerAction, ids?: LayerId[]) => void;
  layerList: LayerListView; layerListState: LayerListState; patchLayerList: (patch: LayerListState) => void;
  layerCommands: ReturnType<typeof layerCommandState>;
  runLayerCommand: (command: LayerCommand, id?: LayerId, ids?: LayerId[]) => void;
  appendLayer: (group?: boolean) => void;
  moveTool: () => void;
  frameCache?: import("./core/frameCache").FrameCache | null;
  doc: PixelDocument; frame: number; layer: number; pixels: Pixels; litPreview?: Pixels | null; blankPreview: boolean;
  valueCheck: boolean; themeChecker: "light" | "dark" | "slate";
  fg: string; bg: string; variant: string | null; liveRecolor: boolean; tab: InspectorTab;
  selectTab: (tab: InspectorTab) => void; edit: EditDoc; error: (error: unknown) => void;
  beginPaletteImport: () => { edit: EditDoc; error: (error: unknown) => void };
  selectLayer: (id: LayerId, toggle?: boolean, range?: boolean, order?: LayerId[]) => void; setVariant: (id: string | null) => void; setLiveRecolor: (value: boolean) => void;
  choose: (color: string, secondary: boolean, remember?: boolean) => void; editColor: (index: number) => void; selectColor: (color: string) => void;
  locatedLayer?: { id: LayerId };
  editVariant: (id?: string) => void; renamingLayer?: LayerId | null; renameLayer: (id: LayerId | null) => void; importReference: (file: File) => void;
  solo: (id: LayerId) => void; settleLayerEdit: () => boolean; showMenu: OpenMenu;
  locale: Locale; paintReady: boolean; recentColors: readonly string[];
  favorites: readonly string[]; favorite: (hex: string) => void; setGradientRamp: (ramp: string) => void;
  addRamp: (colors: string[]) => void; setShadingRamp?: (ramp: string) => void; openColor: (secondary: boolean) => void;
  openFx: (id: LayerId) => void; onPaperDoll: (change: PaperDollChange) => void; exportSlots: () => void;
  shortcut: (id: ShortcutId) => string;
  setOpacityDraft: (draft: { id: LayerId; opacity: number } | null) => void;
  engine: Omit<EnginePanelProps, "doc" | "frameIndex" | "previewPixels">;
  tile: ReactNode; lighting: ReactNode;
};

// The inspector unmounts when hidden. Keep only light view options on the
// in-memory frame list, never a running clock, pixels, or a local object URL.
const previewViews = new WeakMap<PixelDocument["frames"], {
  size: number | "fit"; background: string | null; color: string; tag: string; tagChain: string[]; scrollSpeed: number;
}>();
// The inspector's scroll map belongs to one editor tab and survives document replacements.
const followAgentTabs = new WeakSet<InspectorPositions>();
type PreviewTransport = { mode: "play"; from: number }
  | { mode: "hold"; id: string; occurrence: PreviewOccurrence; finished?: boolean };

function PreviewStage({ animated, active, renderTools }: { animated: boolean; active: boolean; renderTools: () => ReactNode }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { ref: panel, displayed, closing } = usePopupPresence(open || null);
  const title = animated ? label("动画预览设置", "Animation preview settings") : label("实景图缩放", "Backdrop scale");
  useLayoutEffect(() => {
    const button = trigger.current, popup = panel.current;
    if (!open || !button || !popup) return;
    // Keep the artwork visible and the top edge steady as the queue grows.
    const sidebar = button.closest(".inspector") ?? button;
    const top = Math.max(8, button.getBoundingClientRect().top - 8);
    popup.style.top = top + "px";
    popup.style.left = Math.max(8, sidebar.getBoundingClientRect().left - popup.offsetWidth - 8) + "px";
    popup.style.maxHeight = window.innerHeight - top - 8 + "px";
    return bindAnchoredPanel(popup, button, () => setOpen(false));
  }, [open]);
  const Icon = animated ? Wind : SlidersHorizontal;
  return <>
    <button type="button" ref={trigger} className="icon-button preview-stage-trigger" data-tip={title} aria-label={title}
      aria-haspopup="dialog" aria-expanded={open} data-active={active || undefined}
      aria-description={active ? label("已启用预览效果", "Preview effects enabled") : undefined} onClick={() => setOpen(!open)}>
      <Icon aria-hidden />
    </button>
    {displayed && createPortal(<div ref={panel} inert={closing} className="pp-stage-panel" role="dialog" tabIndex={-1} aria-label={title}
      data-shortcuts-local onBlur={event => {
        // A disappearing control can leave Escape and Delete targeted at the document.
        if (open && !event.relatedTarget && document.hasFocus()) event.currentTarget.focus({ preventScroll: true });
      }}>{renderTools()}</div>, document.body)}
  </>;
}

function observeVisibility(update: () => void) {
  document.addEventListener("visibilitychange", update);
  return () => document.removeEventListener("visibilitychange", update);
}
const pageHidden = () => document.hidden;

function Preview({ maximized, agentJob, scrollPositions, doc, frame, pixels, litPreview, variant, frameCache, blankPreview, valueCheck, themeChecker, layout, adjust }: LayoutControls & { maximized: boolean } & Pick<PanelProps,
  "agentJob" | "scrollPositions" | "doc" | "frame" | "pixels" | "litPreview" | "variant" | "frameCache" | "blankPreview" | "valueCheck" | "themeChecker">) {
  const collapsed = layout.hidePreview;
  const hidden = useSyncExternalStore(observeVisibility, pageHidden);
  const suspended = collapsed || maximized || hidden;
  const animated = doc.frames.length > 1;
  const [saved] = useState(() => previewViews.get(doc.frames));
  const [size, setSize] = useState<number | "fit">(saved?.size ?? "fit");
  const [background, setBackground] = useState<string | null>(saved?.background ?? null);
  const previewBackground = background ?? "checker-" + themeChecker;
  const [color, setColor] = useState(saved?.color ?? "#376f46");
  const [backdropUrl, setBackdropUrl] = useState<string | null>(null);
  const [backdropAspect, setBackdropAspect] = useState(0);
  const [backdropScale, setBackdropScale] = useState<1 | 2 | 3>(1);
  const [scrollSpeed, setScrollSpeed] = useState(saved?.scrollSpeed ?? 0);
  const scrollOffsetRef = useRef(0);
  const livePreviewRef = useRef<HTMLDivElement>(null);
  const [tagChain, setTagChain] = useState<string[]>(saved?.tagChain ?? []);
  const backdropInputRef = useRef<HTMLInputElement>(null);
  const [transport, setTransport] = useState<PreviewTransport | null>(null);
  const [tag, setTag] = useState(saved?.tag ?? "");
  const [cursor, setCursor] = useState<{
    transport: PreviewTransport; step: number; id: string; occurrence: PreviewOccurrence;
  }>();
  const [followAgent, setFollowAgent] = useState(() => followAgentTabs.has(scrollPositions));
  const following = !!agentJob && followAgent;
  // A batch can add a frame and remove the old one, leaving a single new ID.
  const playback = agentJob?.kind === "playback";
  const draftFrames = following && !suspended ? agentJob.strokes.preview.frames : null;
  const watchTip = !!draftFrames && (draftFrames.length > 1
    || (playback && (animated || draftFrames[0]?.id !== doc.frames[0]?.id)));
  const agent = useAgentDisplay(watchTip ? agentJob : undefined, doc, "live");
  // Keep existing playback frames in timeline coordinates. Streams and new
  // playback frames use the draft's index and pixels together, only in this panel.
  const editorTip = playback ? agent?.target : null;
  const tip = editorTip ?? agent?.draftTarget;
  const tracking = tip != null;
  const displayDoc = !editorTip && agent?.draftTarget ? agent.doc : doc;
  const waitingForTip = watchTip && !tracking;

  function changeFollow(enabled: boolean) {
    if (enabled) followAgentTabs.add(scrollPositions);
    else followAgentTabs.delete(scrollPositions);
    setFollowAgent(enabled);
  }

  useLayoutEffect(() => {
    if (!backdropUrl) return;
    const image = new window.Image();
    image.onload = () => setBackdropAspect(image.naturalWidth / image.naturalHeight);
    image.onerror = () => {
      setBackdropUrl(null);
      setBackground(current => current === "backdrop" ? null : current);
    };
    image.src = backdropUrl;
    return () => {
      image.onload = image.onerror = null;
      URL.revokeObjectURL(backdropUrl);
    };
  }, [backdropUrl]);
  useEffect(() => {
    previewViews.set(doc.frames, { size, background: background === "backdrop" ? null : background,
      color, tag, tagChain, scrollSpeed });
  }, [doc.frames, size, background, color, tag, tagChain, scrollSpeed]);

  // A queue can still contain valid occurrences after all but one Tag are removed.
  const validChain = useMemo(() => animated
    ? tagChain.flatMap(id => doc.tags.find(t => t.id === id) ?? []) : [], [animated, tagChain, doc.tags]);
  const selected = animated && tag ? doc.tags.find(t => t.id === tag) : undefined;
  // Painting changes cels, but should not restart an independent preview.
  const timing = useMemo(() => doc.frames.map(f => f.durationMs).join(","), [doc.frames]);
  const plan = useMemo(() => {
    const durations = timing.split(",").map(ms => ({ durationMs: Number(ms) }));
    return createLivePreviewPlan(durations, validChain.length ? validChain : selected ? [selected] : []);
  }, [timing, validChain, selected]);
  const playing = transport?.mode === "play" && animated && plan.steps.length > 0 && !tracking;
  const heldStep = useMemo(() => transport?.mode === "hold"
    ? previewStepForFrame(plan, doc.frames.findIndex(f => f.id === transport.id), transport.occurrence)
    : -1, [transport, doc.frames, plan]);
  // A new play request has an explicit start. For an existing clock, including
  // one suspended by collapse or Agent follow, edits can shift step numbers.
  const currentStep = useMemo(() => {
    if (transport?.mode !== "play") return heldStep;
    if (cursor?.transport !== transport) return transport.from;
    const item = plan.steps[cursor.step];
    if (item === cursor.occurrence && doc.frames[item.frameIndex].id === cursor.id) return cursor.step;
    return Math.max(0, previewStepForFrame(plan, doc.frames.findIndex(f => f.id === cursor.id), cursor.occurrence));
  }, [transport, heldStep, cursor, plan, doc.frames]);
  const displayed = tip?.frameIndex ?? plan.steps[currentStep]?.frameIndex ?? frame;
  const chainCursor = plan.steps[currentStep]?.slot ?? 0;
  const activeChainTagId = validChain[chainCursor]?.id;
  const tagData = validChain[chainCursor] ?? selected;

  useEffect(() => {
    // Deleted tag IDs can be reused by the next new tag. Prune them permanently.
    if (tag && !selected) setTag("");
    if (tagChain.length !== validChain.length) setTagChain(validChain.map(t => t.id));
    if (!animated || !plan.steps.length || (transport?.mode === "hold" && heldStep < 0)) setTransport(null);
  }, [animated, plan, tag, selected, tagChain, validChain, transport, heldStep]);

  function togglePreview() {
    if (tracking) changeFollow(false);
    if (playing) setTransport({ mode: "hold", id: doc.frames[displayed].id, occurrence: plan.steps[currentStep] });
    else if (transport?.mode !== "play") setTransport({ mode: "play", from: transport && !transport.finished && heldStep >= 0 ? heldStep : 0 });
  }
  function selectRange(next: string) {
    if (following) changeFollow(false);
    setTag(next);
    setTagChain([]);
    setTransport(transport?.mode === "play" ? { mode: "play", from: 0 } : null);
  }
  const advancePreview = useEffectEvent((index: number, step: number) => {
    if (transport?.mode === "play") setCursor({ transport, step, id: doc.frames[index].id, occurrence: plan.steps[step] });
  });
  const finishPreview = useEffectEvent(() => {
    const last = plan.steps[plan.steps.length - 1];
    setTransport({ mode: "hold", id: doc.frames[last.frameIndex].id, occurrence: last, finished: true });
  });
  useLayoutEffect(() => {
    if (!playing || suspended) return;
    return startPlayback(plan, {
      startStep: currentStep,
      onFrame: advancePreview,
      onFinish: finishPreview,
    });
  }, [playing, transport, plan, suspended]);

  useLayoutEffect(() => {
    const el = livePreviewRef.current;
    if (!el) return;
    const backdrop = previewBackground === "backdrop";
    if (!scrollSpeed || (!backdrop && !previewBackground.startsWith("checker-"))) {
      scrollOffsetRef.current = 0;
      el.style.backgroundPositionX = "";
      return;
    }
    if (suspended || (!playing && !scrollOffsetRef.current) || (backdrop && !backdropAspect)) return;
    let raf = 0, last = 0, period = 0;
    // Keep signed travel across zoom and resize. Only wrap the painted position.
    const position = () => {
      const offset = scrollOffsetRef.current % period;
      el.style.backgroundPositionX = `${offset < 0 ? offset + period : offset}px`;
    };
    const tick = (now: number) => {
      // Match startPlayback's elapsed time even when a late tick skips frames.
      const dt = Math.max(0, now - last) / 1000;
      last = Math.max(last, now);
      scrollOffsetRef.current += scrollSpeed * dt;
      position();
      raf = requestAnimationFrame(tick);
    };
    // The checker uses a CSS length. A backdrop repeats at its intrinsic aspect
    // times the scaled preview height, which can give a fractional tile width.
    const observer = new ResizeObserver(([entry]) => {
      const height = entry.contentRect.height;
      const width = backdrop ? height * backdropAspect * backdropScale : parseFloat(getComputedStyle(el).backgroundSize);
      period = height > 0 && width > 0 && Number.isFinite(width) ? width : 0;
      if (!period) {
        cancelAnimationFrame(raf);
        raf = 0;
        return;
      }
      position();
      if (playing && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    });
    observer.observe(el);
    return () => { observer.disconnect(); cancelAnimationFrame(raf); };
  }, [playing, suspended, scrollSpeed, previewBackground, backdropAspect, backdropScale]);

  const liveInk = useAgentFrame(suspended ? undefined : agentJob, displayDoc, displayed, variant);
  const hasLiveInk = !!liveInk;
  // Only the canvas-following preview can reuse its light result. An independent
  // preview must not flash a single lit frame when playback crosses the cursor.
  const canvasLight = !suspended && !transport && !tracking && displayed === frame ? litPreview : null;
  const preview = useMemo(() => suspended || hasLiveInk ? null : displayed === frame ? blankPreview ? null : pixels
    : Object.keys(doc.frames[displayed].cels).length ? frameCache?.pixels(displayed) ?? compositeFrame(doc, displayed, { forExport: true, variantId: variant }) : null,
    [suspended, hasLiveInk, doc, displayed, frame, pixels, variant, frameCache, blankPreview]);

  function loadBackdrop(file: File) {
    const url = URL.createObjectURL(file);
    setBackdropAspect(0);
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
  };

  return <section className={"inspector-card live-card" + (collapsed ? " is-collapsed" : "")} aria-label={label("实时预览", "Live preview")}>
    <header>
      <button type="button" className="section-toggle" aria-expanded={!collapsed} onClick={() => {
        adjust({ hidePreview: !collapsed });
      }}>
        <CollapseChevron open={!collapsed} size={14} /><span>{label("实时预览", "Live preview")}</span>
      </button>
      {agentJob && <IconButton icon={Pencil} active={following}
        className={"preview-agent-follow" + (tracking ? " is-tracking" : waitingForTip ? " is-waiting" : "")}
        title={waitingForTip ? label("跟随 Agent 作画帧 · 等待落笔", "Follow Agent frame · Waiting for a stroke")
          : tracking ? label(`预览跟随 Agent 第 ${displayed + 1} 帧`, `Following Agent frame ${displayed + 1} in preview`)
            + (displayed === frame && tip.frameId === doc.frames[frame]?.id ? "" : label(` · 编辑第 ${frame + 1} 帧`, ` · Editing frame ${frame + 1}`))
          : label("跟随 Agent 作画帧", "Follow Agent frame")}
        click={() => {
          if (collapsed && !following) adjust({ hidePreview: false });
          changeFollow(!following);
        }} />}
      {(animated || useBackdrop) && <PreviewStage animated={animated} renderTools={renderStageTools}
        active={!collapsed && (scrollSpeed !== 0 || useBackdrop || validChain.length > 0)} />}
      {!collapsed && animated && <IconButton icon={playing ? Pause : Play}
        title={tracking ? label("退出跟随并播放预览", "Stop following and play preview")
          : playing ? label("暂停实时预览", "Pause live preview") : label("播放实时预览", "Play live preview")}
        active={playing} click={togglePreview} />}
      {!tracking && heldStep >= 0 && animated ? <button type="button" className="mono preview-index preview-follow"
        aria-label={label("回到当前帧", "Return to current frame")}
        aria-description={label(`预览第 ${displayed + 1} 帧，当前第 ${frame + 1} 帧`, `Preview frame ${displayed + 1}, current frame ${frame + 1}`)}
        data-tip={label(`回到当前帧（第 ${frame + 1} 帧）`, `Return to current frame (${frame + 1})`)}
        onClick={() => setTransport(null)}>
        <Undo2 size={12} aria-hidden />{displayed + 1}/{doc.frames.length}
      </button> : <span className="mono preview-index">{displayed + 1} / {displayDoc.frames.length}</span>}
    </header>
    <CollapsibleSection open={!collapsed}>
      <div ref={livePreviewRef} className={"live-preview" + (useBackdrop ? " is-backdrop" : " checker " + previewBackground) + (size === "fit" ? " fit" : "")}
        style={previewStyle}>
        <div className="preview-art" style={size !== "fit" ? { width: doc.width * size, height: doc.height * size } : undefined}>
          <Artwork width={doc.width} height={doc.height} suspended={suspended} pixels={liveInk?.pixels ?? canvasLight ?? preview} className={valueCheck ? "value-check-art" : undefined}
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
            if (next === "backdrop" && !backdropUrl) backdropInputRef.current?.click();
            else setBackground(next);
          }} />
        {background === "custom" && <input aria-label={label("自定义预览底色", "Custom preview background")} type="color" value={color} onChange={(e) => setColor(e.currentTarget.value)} />}
        {background === "backdrop" && (
          <IconButton icon={ImagePlus} title={label("选择游戏实景背景图", "Choose game backdrop image")} click={() => backdropInputRef.current?.click()} />
        )}
      </div>
      {animated && doc.tags.length > 0 && <div className="preview-tools">
        <VisualSelect size="xs" className="grow" ariaLabel={label("预览动画标签", "Preview animation tag")} value={tagData?.id ?? ""}
          options={[
            { value: "", label: label("全部帧", "All frames") },
            ...doc.tags.map(({ id, name }) => ({ value: id, label: name })),
          ]}
          onChange={selectRange} />
      </div>}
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

  function renderStageTools() {
    return <>
      {animated && <div className="pp-stage-row">
        <span className="pp-stage-label">{label("背景滚动", "Scroll speed")}</span>
        <SegmentedControl
          size="xs"
          ariaLabel={label("背景滚动速度", "Background scroll speed")}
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
      </div>}
      {useBackdrop && (
        <div className="pp-stage-row">
          <span className="pp-stage-label">{label("实景图缩放", "Backdrop scale")}</span>
          <SegmentedControl
            size="xs"
            ariaLabel={label("实景图缩放", "Backdrop scale")}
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
      {animated && (doc.tags.length > 1 || validChain.length > 0) && (
        <div className="pp-stage-chain">
          <div className="pp-stage-row">
            <span className="pp-stage-label"><ListVideo size={14} aria-hidden="true" />{label("播放队列", "Tag queue")}</span>
            {validChain.length > 0 && (
              <button type="button" className="pp-chip-btn" onClick={event => {
                event.currentTarget.closest<HTMLElement>(".pp-stage-panel")?.focus({ preventScroll: true });
                selectRange(tag);
              }}>
                {label("清空", "Clear")}
              </button>
            )}
          </div>
          {doc.tags.length > 1 && <div className="pp-stage-tags">
            {doc.tags.map((item) => (
              <button
                key={item.id}
                type="button"
                className="pp-chip-btn" data-tip={item.name} aria-pressed={activeChainTagId === item.id}
                onClick={() => {
                  if (following) changeFollow(false);
                  setTagChain([...validChain.slice(-7).map(t => t.id), item.id]);
                  setTransport({ mode: "play", from: 0 });
                }}
              >
                + {item.name}
              </button>
            ))}
          </div>}
          {validChain.length > 0 && (
            <div className="pp-stage-queue mono">
              {validChain.map(({ id, name }, idx) => {
                return (
                  <span key={`${id}-${idx}`} className={idx === chainCursor ? "is-now" : undefined}>
                    {idx > 0 ? " → " : ""}{name}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>;
  }
}

function replaceSlots(doc: PixelDocument, palette: readonly string[]): PixelDocument {
  if (palette.length === doc.palette.length && palette.every((color, index) => color === doc.palette[index])) return doc;
  return { ...doc, palette: [...palette], paletteVariants: doc.paletteVariants.map((variant) => ({
    ...variant, colors: palette.map((color, index) => variant.colors[index] ?? color),
  })) };
}

const normalizedSwatch = (color: string) => formatColor(parseColor(color));

const PaletteCard = memo(function PaletteCard(props: PaletteCardProps) {
  const { pickerTarget, setPickerTarget, rampAnchor, layout, adjust, locale } = props;
  const [rampTrigger, setRampTrigger] = useState<HTMLButtonElement | null>(null);
  const closeRamp = useCallback((event?: MouseEvent<HTMLButtonElement>) => {
    setRampTrigger(null);
    if (event?.type === "click") rampTrigger?.focus({ preventScroll: true });
  }, [rampTrigger]);
  const setPickerCollapsed = useCallback((hidePicker: boolean) => adjust({ hidePicker }), [adjust]);
  const pickerColor = useCallback((target: ColorPickerTarget, hex: string, remember?: boolean) =>
    props.choose(hex, target === "background", remember), [props.choose]);
  const openFullPicker = useCallback((target: ColorPickerTarget) => props.openColor(target === "background"), [props.openColor]);
  const { doc, edit, fg, bg, variant, choose, editColor, selectColor, showMenu } = props;
  const source = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const [reveal, setReveal] = useState<{ index: number }>();
  const lastReveal = useRef<typeof reveal>(undefined);
  const dragPalette = useRef(doc.palette);
  const swatchSort = usePointerSort("x", (from, to) => {
    const expected = dragPalette.current;
    edit(latest => tryReorderPaletteColor(latest, Number(from), Number(to.key), expected));
  });
  const activeVariant = doc.paletteVariants.find(({ id }) => id === variant);
  const bases = useMemo(() => doc.palette.map(normalizedSwatch), [doc.palette]);
  const colors = useMemo(() => activeVariant ? bases.map((base, i) => normalizedSwatch(activeVariant.colors[i] ?? base)) : bases,
    [bases, activeVariant]);
  const secondary = pickerTarget === "background";
  const background = normalizedSwatch(bg);
  const current = secondary ? background : normalizedSwatch(fg);
  // The first matching source owns the mapping, even when several skins look identical.
  const slot = bases.indexOf(current);
  const target = secondary ? label("背景色", "background") : label("前景色", "foreground");
  const action = slot < 0 ? label(`添加${target}到色板`, `Add ${target} to palette`)
    : label(`定位${target} · 第 ${slot + 1} 格`, `Locate ${target} · Slot ${slot + 1}`);
  const overLut = bases.length > 256;
  const countTip = overLut
    ? label(`${bases.length} 色，超过 Shader LUT 导出的 256 色上限`, `${bases.length} colors exceed the 256-color limit for Shader LUT export`)
    : label(`调色板共 ${bases.length} 色`, `${bases.length} palette colors`);
  const preset = PALETTE_PRESETS.find(({ colors }) => colors.length === doc.palette.length && colors.every((color, i) => color === doc.palette[i]));
  function addOrLocate() {
    if (slot < 0) edit((latest) => appendUniqueColors(latest, [current]));
    if (layout.hidePalette) adjust({ hidePalette: false });
    setReveal({ index: slot < 0 ? bases.length : slot });
  }
  // Move focus only. Native Tab order and Enter/Space color selection stay intact.
  function navigateSwatch(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowLeft": next = index - 1; break;
      case "ArrowRight": next = index + 1; break;
      case "ArrowUp":
      case "ArrowDown": {
        if (!grid.current) return;
        const columns = getComputedStyle(grid.current).gridTemplateColumns.split(" ").length;
        next = index + (event.key === "ArrowDown" ? columns : -columns);
        break;
      }
      case "Home": next = 0; break;
      case "End": next = colors.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const button = grid.current?.children[next];
    if (!(button instanceof HTMLButtonElement)) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }
  // Only Add/Locate may reveal a swatch. Leave keyboard focus on the trigger.
  useLayoutEffect(() => {
    if (!reveal || lastReveal.current === reveal || layout.hidePalette) return;
    const list = grid.current;
    const item = list?.children[reveal.index];
    if (!list || !item) return;
    // A collapsed accordion still has children, but its final scrollport isn't measurable yet.
    const opening = list.closest(".palette-body")?.getAnimations();
    if (opening?.length) {
      let cancelled = false;
      void Promise.allSettled(opening.map(animation => animation.finished)).then(() => {
        if (!cancelled) setReveal({ ...reveal });
      });
      return () => { cancelled = true; };
    }
    lastReveal.current = reveal;
    const box = item.getBoundingClientRect();
    const bounds = list.getBoundingClientRect();
    const pane = list.closest<HTMLElement>(".inspector-colors");
    const outer = list.closest<HTMLElement>(".inspector-content");
    const fade = pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop > 2 ? 20 : 0;
    const bottom = Math.min((pane?.getBoundingClientRect().bottom ?? Infinity) - fade, outer?.getBoundingClientRect().bottom ?? Infinity);
    // A pinned layer panel can clip the last rows. Give them room to scroll above the fade
    // without resizing the card. Drop the extra inset when the surrounding view changes.
    const available = Math.floor(bottom - bounds.top);
    const clipped = available >= box.height && available < list.clientHeight && list.scrollHeight > list.clientHeight;
    const height = clipped ? available : list.clientHeight;
    const listeners = new AbortController();
    const clearInset = () => { listeners.abort(); list.style.paddingBottom = ""; };
    if (clipped) list.style.paddingBottom = `${list.clientHeight - height + 2}px`;
    const top = box.top - bounds.top;
    if (top < 0 || top + box.height > height) list.scrollTop += top - (height - box.height) / 2;
    // A short palette has no internal overflow. A tall layer panel may leave
    // less than a row above the fade. Only then move the enclosing scrollport.
    for (const port of [pane, outer]) {
      if (!port || port.scrollHeight <= port.clientHeight || getComputedStyle(port).overflowY !== "auto") continue;
      const row = item.getBoundingClientRect(), viewport = port.getBoundingClientRect();
      const bottom = viewport.bottom - (port === pane ? fade : 0);
      if (row.top < viewport.top) port.scrollTop -= Math.ceil(viewport.top - row.top);
      else if (row.bottom > bottom) port.scrollTop += Math.ceil(row.bottom - bottom);
    }
    if (clipped) {
      // A scroll queued before Locate can arrive after this reveal has finished.
      for (const port of [pane, outer]) {
        if (!port) continue;
        const initialTop = port.scrollTop;
        port.addEventListener("scroll", () => {
          if (port.scrollTop !== initialTop) clearInset();
        }, { signal: listeners.signal });
      }
      window.addEventListener("resize", clearInset, { signal: listeners.signal });
    }
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reduced.matches) return clearInset;
    const pulse = item.animate([{ outlineOffset: "2px", outlineWidth: "3px" }, { outlineOffset: "-1px", outlineWidth: "2px" }],
      { duration: 380, easing: "ease-out" });
    const cancel = () => pulse.cancel();
    reduced.addEventListener("change", cancel);
    return () => {
      clearInset();
      reduced.removeEventListener("change", cancel);
      cancel();
    };
  }, [reveal, bases, props.layout]);
  const extension = (file: File) => file.name.split(".").pop()?.toLowerCase();
  async function importPalette(file: File) {
    const target = props.beginPaletteImport();
    try {
      const suffix = extension(file);
      const result = suffix === "png" ? tryParsePaletteStrip(await decodeLocalImage(file))
        : tryImportPaletteText(await file.text(), suffix);
      if (!result.ok) return target.error(result.error);
      target.edit((latest) => replaceSlots(latest, result.value));
    } catch (error) { target.error(error); }
  }
  function exportPalette(kind: "gpl" | "hex" | "pal" | "png") {
    try {
      const base = doc.name.replace(/[<>:"/\\|?*]/g, "_") || "palette";
      if (kind === "png") {
        const result = tryCreatePaletteStrip(colors);
        if (!result.ok) return props.error(result.error);
        const { pixels, width, height } = result.value;
        downloadPng(pixels, width, height, base + ".png");
      } else {
        const result = kind === "gpl" ? trySerializeGpl({ name: doc.name, colors }) : kind === "hex" ? trySerializeHex(colors) : trySerializePal(colors);
        if (!result.ok) return props.error(result.error);
        const text = result.value;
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
      { text: label("提取色板 · 本帧可见合成", "Extract palette · Visible frame composite"),
        action: () => edit((doc) => applyExtractedPalette(doc, { frameIndex: props.frameRef.current, variantId: variant, keepHiddenMappings: true })) },
      { text: label("提取工程源色 · 含隐藏层和瓦片", "Extract project colors · Hidden layers and tiles included"),
        action: () => edit((doc) => applyExtractedPalette(doc, { source: "project" })) },
      { text: label("按色相排序", "Sort by hue"), action: () => edit((doc) => sortPalette(doc, "hue")) },
      { text: label("按亮度排序", "Sort by luminance"), action: () => edit((doc) => sortPalette(doc, "luminance")) },
      { text: label("清理未使用颜色 · 工程源色和变体", "Remove unused colors · Project sources and skins"), action: () => edit(removeUnusedColors) }, null,
      { text: label("新建皮肤变体", "New palette skin"), action: () => props.editVariant() },
      { text: label("重命名当前皮肤", "Rename current skin"), disabled: !activeVariant, action: () => props.editVariant(variant ?? undefined) },
      { text: label("删除当前皮肤", "Delete current skin"), disabled: !activeVariant, action: () => { if (variant) edit((doc) => removePaletteVariant(doc, variant)); } },
    ];
  }
  function swatchMenu(index: number, color: string): MenuItem[] {
    const mapped = bases[index] !== colors[index];
    const favorite = props.favorites.includes(color);
    return [
      { text: activeVariant ? label("编辑皮肤色", "Edit skin color") : label("编辑颜色", "Edit color"), action: () => editColor(index) },
      { text: mapped ? label("源色设为前景色", "Set source as foreground") : label("设为前景色", "Set as foreground"), action: () => choose(color, false) },
      { text: mapped ? label("源色设为背景色", "Set source as background") : label("设为背景色", "Set as background"), action: () => choose(color, true) },
      { text: mapped ? (favorite ? label("取消收藏源色", "Unstar source color") : label("收藏源色", "Star source color"))
          : (favorite ? label("取消收藏此色", "Remove favorite") : label("收藏此色", "Favorite color")),
        action: () => props.favorite(color) },
      { text: mapped ? label("选中源色像素", "Select source pixels") : label("选中该颜色的像素", "Select pixels of this color"), action: () => selectColor(color) }, null,
      { text: label("删除色块", "Delete swatch"), action: () => edit(latest => tryRemovePaletteColor(latest, index, doc.palette)) },
    ];
  }
  return <section className={"inspector-card palette-card" + (layout.hidePalette ? " is-collapsed" : "")}>
    <header><button type="button" className="section-toggle" aria-expanded={!layout.hidePalette} aria-description={countTip} data-tip={countTip}
      onClick={() => adjust({ hidePalette: !layout.hidePalette })}>
      <CollapseChevron open={!layout.hidePalette} size={14} />{label("调色板", "Palette")}
      <span className={"palette-count" + (overLut ? " over-lut" : "")} aria-hidden>{bases.length}</span></button>
      <IconButton icon={Sparkles} title={label("色阶工具", "Color ramps")} popup="dialog" expanded={!!rampTrigger}
        click={(e) => setRampTrigger(rampTrigger ? null : e.currentTarget)} />
      <IconButton icon={Link2} title={activeVariant ? label("仅默认皮肤可联动改色", "Live recolor is only available on the default skin") : label("联动改色", "Live recolor")}
        disabled={!!activeVariant} active={!activeVariant && props.liveRecolor} click={() => props.setLiveRecolor(!props.liveRecolor)} />
      <IconButton icon={slot < 0 ? Plus : Crosshair} title={action} click={addOrLocate} />
      <IconButton popup="menu" icon={Ellipsis} title={label("调色板菜单", "Palette menu")} click={(event) => showMenu(event.currentTarget, menu())} /></header>
    <ColorRamp trigger={rampTrigger} dismiss={closeRamp} anchor={rampAnchor} secondary={secondary}
      fg={fg} bg={bg} choose={choose} addRamp={props.addRamp}
      setShadingRamp={props.setShadingRamp} setGradientRamp={props.setGradientRamp} />
    <CollapsibleSection open={!layout.hidePalette} className="palette-body">
      {props.paintReady && <Suspense fallback={null}><LazyInlineColorPicker foreground={fg} background={bg} target={pickerTarget}
        collapsed={layout.hidePicker} recentColors={props.recentColors} onCollapsedChange={setPickerCollapsed} onTargetChange={setPickerTarget}
        anchor={rampAnchor}
        favorites={props.favorites} favorite={props.favorite}
        onColorChange={pickerColor} onAddRamp={props.addRamp}
        onOpenFullPicker={openFullPicker} locale={locale} /></Suspense>}
      <div className="palette-selectors">
        <VisualSelect size="xs" ariaLabel={label("调色板预设", "Palette preset")} value={preset?.id ?? ""}
          placeholder={label("应用预设", "Apply preset")}
          options={PALETTE_PRESETS.map(({ id, name }) => ({ value: id, label: name }))}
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
      <div className="palette-grid" ref={grid} data-sort-list onClickCapture={swatchSort.guardClick}>{colors.map((color, i) => {
        const base = bases[i];
        const tip = base === color ? color : label(`源色 ${base} → 皮肤色 ${color}`, `Source ${base} → Skin ${color}`);
        return <button key={i} type="button" className={"swatch checker checker-slate" + (swatchSort.active?.target === String(i) ? " sort-over" : "")}
          data-sort-key={String(i)} aria-label={tip} title={tip} aria-pressed={base === current}
          onKeyDown={(event) => navigateSwatch(event, i)}
          onPointerDown={(event) => {
            if (event.button === 0) dragPalette.current = doc.palette;
            swatchSort.start(event, String(i));
          }} onClick={(event) => choose(base, secondary || event.shiftKey)} onDoubleClick={() => editColor(i)}
          onContextMenu={(event) => { event.preventDefault(); showMenu({ x: event.clientX, y: event.clientY }, swatchMenu(i, base)); }}>
          <span style={{ backgroundColor: color }} />{base === background && <i aria-hidden />}
        </button>;
      })}</div>
    </CollapsibleSection>
    <input ref={source} type="file" hidden accept=".gpl,.hex,.pal,.png" onChange={(event) => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) void importPalette(file);
    }} />
  </section>;
});

const modes: Record<BlendMode, readonly [string, string]> = {
  normal: ["正常", "Normal"], multiply: ["正片叠底", "Multiply"], screen: ["滤色", "Screen"],
  overlay: ["叠加", "Overlay"], add: ["线性减淡", "Linear dodge"], darken: ["变暗", "Darken"],
  lighten: ["变亮", "Lighten"], softLight: ["柔光", "Soft light"], colorDodge: ["颜色减淡", "Color dodge"],
  colorBurn: ["颜色加深", "Color burn"], color: ["颜色", "Color"], luminosity: ["明度", "Luminosity"],
};

function Opacity({ layer, edit, preview }: { layer: Layer; edit: EditLayer; preview: PanelProps["setOpacityDraft"] }) {
  const [opacity, setOpacity] = useState(layer.opacity);
  const pending = useRef<number | null>(null);
  useEffect(() => { setOpacity(layer.opacity); }, [layer.opacity]);
  useEffect(() => () => preview(null), [preview]);
  function commit() {
    const next = pending.current;
    pending.current = null;
    if (next === null) return;
    preview(null);
    if (next !== layer.opacity) edit((doc) => tryUpdateLayer(doc, layer.id, { opacity: next }));
  }
  return <FillSlider label={label("不透明度", "Opacity")} min={0} max={100} value={opacity} displayValue={`${opacity}%`}
    className="opacity-field"
    onChange={(next) => {
      pending.current = next; setOpacity(next); preview({ id: layer.id, opacity: next });
    }} onCommit={commit} />;
}

function LayerNameInput({ layer, edit, renameLayer, order, finish }: Pick<PanelProps, "renameLayer">
  & { edit: EditLayer; layer: Layer; order: LayerId[]; finish: () => void }) {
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
      finish();
    }}
    onBlur={(event) => {
      const value = event.currentTarget.value;
      const name = value.trim();
      renameLayer(null);
      if (name && name !== layer.name && value !== layer.name) {
        edit((doc) => tryUpdateLayer(doc, layer.id, { name }), label("重命名图层", "Rename layer"));
      }
    }} />;
}

const LayerThumbnail = memo(function LayerThumbnail({ width, height, pixels, playbackVersion }: {
  width: number; height: number; pixels: Pixels | null; playbackVersion: number;
}) {
  // Playback writes into the same array. A fresh view invalidates both Artwork
  // and its scaled-pixel cache without copying a full-size cel on every tick.
  const source = pixels && playbackVersion ? pixels.subarray() : pixels;
  return <Artwork width={width} height={height} pixels={source} maxSide={26} />;
});

const LayersCard = memo(function LayersCard(props: LayersCardProps) {
  const { doc, layer: selectedIndex, selectLayer, showMenu, frame, solo, setOpacityDraft } = props;
  const edit: EditLayer = (apply, title) => props.edit(base => {
    const result = apply(base);
    if (result.ok) return result.value;
    props.error(result.error);
    return base;
  }, title);
  const source = useRef<HTMLInputElement>(null);

  const selected = doc.layers[selectedIndex];
  // Linked pixels may be protected in another frame. Resolve only the live paint
  // target, not every row (or the Agent's independently changing preview).
  const currentAccess = useMemo(() => selected.kind === "raster"
    ? rasterCelAccess(doc, selected.id, doc.frames[frame].id) : null, [doc, selected, frame]);
  const { selectedIds, layerAction, layout, adjust } = props;
  const multi = selectedIds.length > 1;
  const { layerSearch: search = null, layerFolds, foldedAt } = props.layerListState ?? {};
  const [focusSearch, setFocusSearch] = useState(false);
  const [cursor, setCursor] = useState<LayerId | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const visibleBeforeExpand = useRef<ReadonlySet<LayerId> | null>(null);
  const focusRow = useRef(false);
  const located = props.locatedLayer?.id === selected.id ? props.locatedLayer : undefined;
  const { order, rangeOrder, expanded, matches, filtering, children, channels, materialRoot, path, indexById } = props.layerList;
  const orderSet = useMemo(() => new Set(order), [order]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  // Rows and editing stay on the user's frame. The draft owns its own cel IDs
  // (including empty cells and links detached on write), even after a frame move.
  const display = useAgentDisplay(props.agentJob, doc);
  const draftFrame = display?.frame(frame) ?? -1;
  const thumbDoc = display && draftFrame >= 0 ? display.doc : doc;
  const thumbFrame = thumbDoc.frames[draftFrame >= 0 ? draftFrame : frame];
  const target = display?.target;
  const targetPath = target ? path(target.layerId) : [];
  const markedLayer = targetPath.find((node, index) => order.includes(node.id) && (index === 0 || !expanded.has(node.id)));
  const agentHint = target && markedLayer ? label(`Agent 正在绘制第 ${target.frameIndex + 1} 帧 · ${targetPath[0].name}`,
    `Agent drawing frame ${target.frameIndex + 1} · ${targetPath[0].name}`) : undefined;
  const matchIndex = cursor === null ? 0 : Math.max(0, matches.indexOf(cursor));
  const candidate = matches[matchIndex];
  const { outside } = props.layerCommands;
  const revealTitle = label(`显示所选 · ${outside} 层未列出`, `Reveal selection · ${outside} not shown`);
  useLayoutEffect(() => {
    if (located) setCursor(null);
  }, [located]);
  // The picker may finish loading after the first scroll. Only follow a row that was in view
  // before the list shrank, leaving a manually scrolled list alone.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    let height = 0;
    const resize = new ResizeObserver(() => {
      const before = height;
      height = el.clientHeight;
      if (!height || (before && height >= before)) return;
      const row = el.querySelector(".layer-search-hit") ?? el.querySelector(".layer-row.current");
      if (!row) return;
      const box = row.getBoundingClientRect();
      const top = box.top - el.getBoundingClientRect().top;
      const bottom = top + box.height;
      if (before && (top < -1 || bottom > before + 1)) return;
      if (top < 0) el.scrollTop += top;
      else if (bottom > height) el.scrollTop += bottom - height;
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  useLayoutEffect(() => {
    const target = filtering && !props.renamingLayer ? ".layer-search-hit" : ".layer-row.current";
    const row = list.current?.querySelector(target);
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (focusRow.current && row) {
      focusRow.current = false;
      row.querySelector<HTMLButtonElement>(".layer-select")?.focus({ preventScroll: true });
    }
  }, [selected.id, props.renamingLayer, located, search, candidate, foldedAt]);
  // Only an explicit disclosure should fade in children, not a search or tab remount.
  useLayoutEffect(() => {
    const before = visibleBeforeExpand.current;
    visibleBeforeExpand.current = null;
    if (!before || filtering || !list.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const row of list.current.querySelectorAll<HTMLElement>(".layer-row")) {
      if (before.has(row.dataset.sortKey!)) continue;
      row.dataset.entering = "";
      const clear = (event: AnimationEvent) => {
        if (event.target !== row) return;
        row.removeEventListener("animationend", clear);
        row.removeEventListener("animationcancel", clear);
        delete row.dataset.entering;
      };
      row.addEventListener("animationend", clear);
      row.addEventListener("animationcancel", clear);
    }
  }, [order, filtering]);
  function closeSearch(jump = false) {
    setCursor(null);
    if (jump) {
      focusRow.current = true;
      const folds = new Map(layerFolds);
      if (filtering && outside) doc.layers.forEach((node, index) => {
        if (node.kind === "group" && layerAncestors(doc.layers, index).some(parent => selectedIds.includes(parent.id))) {
          folds.set(node.id, false);
        }
      });
      props.patchLayerList({ layerSearch: null, foldedAt: null, layerFolds: folds });
    } else {
      props.patchLayerList({ layerSearch: null });
      list.current?.closest(".layers-card")?.querySelector<HTMLButtonElement>(".layer-search-toggle")?.focus();
    }
  }
  function toggleGroup(id: LayerId) {
    const closing = expanded.has(id);
    visibleBeforeExpand.current = closing ? null : orderSet;
    const hidesSelection = closing && selectedIds.some(key => path(key).slice(1).some(parent => parent.id === id));
    props.patchLayerList({ layerFolds: new Map(layerFolds).set(id, closing),
      foldedAt: hidesSelection ? id : id === foldedAt ? null : foldedAt });
  }
  const roots = layerRoots(doc.layers, selectedIds);
  const groupsOnly = roots.every((node) => node.kind === "group");
  const siblings = children.get(selected.parentId) ?? [];
  const selectionAt = siblings.indexOf(selected);
  const overLimit = doc.layers.length >= MAX_LAYERS;
  function shift(direction: number) {
    const next = siblings[selectionAt + direction];
    if (selectionAt < 0 || !next) return;
    if (materialRoot) {
      edit((doc) => tryDropLayers(doc, [selected.id], next.id, direction > 0 ? 0 : 1));
      return;
    }
    edit((doc) => tryReorderLayer(doc, selected.id, { parentId: selected.parentId, index: selectionAt + direction }));
  }
  function layerMenu(layer: Layer): MenuItem[] {
    const ids = selectedIds.includes(layer.id) ? selectedIds : [layer.id];
    const commands = layerCommandState(doc, props.layerList, ids, layer.id);
    if (commands.outside) return [
      { text: label("显示所选图层", "Reveal selected layers"), icon: Focus, action: () => closeSearch(true) },
    ];
    const action = (name: LayerAction) => () => layerAction(name, ids);
    return [
      { text: label("编组", "Group layers"), icon: Group, keys: props.shortcut("groupLayers"), action: action("group"), disabled: !commands.group },
      { text: label("解组", "Ungroup layers"), icon: Ungroup, keys: props.shortcut("ungroupLayers"), action: action("ungroup"),
        disabled: !commands.ungroup },
      { text: label("移动所选图层", "Move selected layers"), icon: Move, action: props.moveTool }, null,
      { text: label("重命名", "Rename"), action: () => props.renameLayer(layer.id), keys: props.shortcut("renameLayer") },
      { text: label("复制图层", "Duplicate layer"), action: action("duplicate"), keys: props.shortcut("duplicateLayers"), disabled: !commands.duplicate },
      { text: label("向下合并", "Merge down"), action: () => props.runLayerCommand("merge", layer.id, ids), keys: props.shortcut("merge"), disabled: !commands.merge },
      ...(layer.kind === "raster" || layer.clippingMask ? [{ text: label("剪贴蒙版", "Clipping mask"), keys: props.shortcut("clipping"),
        checked: Boolean(layer.clippingMask), action: () => props.runLayerCommand("clip", layer.id, ids), disabled: !commands.clip }] : []),
      ...(layer.kind === "group" && !layer.parentId ? [{ text: label("装备槽", "Equipment slot"),
        checked: layer.groupMode === "slot", action: () => edit((doc) => trySetGroupMode(doc, layer.id, layer.groupMode === "slot" ? "normal" : "slot"),
          label("切换装备槽", "Toggle equipment slot")) }] : []),
      ...(layer.kind !== "reference" ? [{ text: label("实时图层特效", "Live layer effects"), action: () => props.openFx(layer.id) }] : []),
      { text: label("删除图层", "Delete layer"), action: action("delete"), disabled: !commands.remove,
        detail: commands.materialProtected ? t("layer.materialRequired") : undefined,
        description: commands.materialProtected ? t("layer.materialDelete") : undefined },
      ...(layer.parentId && !channels.has(layer.id) ? [{ text: label("移到顶层", "Move to root"), action: () => edit((doc) => tryReorderLayer(doc, layer.id, { parentId: null })) }] : []),
    ];
  }
  const layerSort = usePointerSort("y", (from, { key, fraction }) => {
    if (filtering || (outside && selectedIds.includes(from))) return;
    const moving = selectedIds.includes(from) ? selectedIds : [from];
    if (moving.some(id => channels.has(id))) return;
    if (!selectedIds.includes(from)) selectLayer(from);
    if (materialRoot && channels.has(key)) { key = materialRoot; fraction = 1; }
    edit((doc) => tryDropLayers(doc, moving, key, fraction), label("移动图层顺序", "Reorder layers"));
  });
  useLayoutEffect(() => {
    const active = layerSort.active;
    const el = list.current;
    if (!el || !active?.target || active.fraction == null || filtering) return;
    const channel = channels.has(active.target);
    const id = channel && materialRoot ? materialRoot : active.target;
    const position = channel ? 1 : active.fraction;
    const index = indexById.get(id);
    if (index === undefined) return;
    const inside = doc.layers[index].kind === "group" && position > .25 && position < .75;
    const mark = inside ? "layer-drop" : position < .5 ? "layer-before" : "layer-after";
    // The flat DOM follows the outline, including the synthetic PBR children.
    const rowFor = (key: LayerId) => el.children.item(order.indexOf(key)) as HTMLElement | null;
    let row = rowFor(id);
    if (!row) return;
    if (!inside) {
      const bounds = el.getBoundingClientRect();
      const pane = el.closest(".inspector-content")!.getBoundingClientRect();
      const top = Math.max(bounds.top, pane.top), bottom = Math.min(bounds.bottom, pane.bottom);
      if (mark === "layer-after" && expanded.has(id)) {
        // Reverse sibling order puts the first child at the bottom. If the
        // subtree runs off screen keep the cue on its header or visible map.
        let tail = id;
        while (expanded.has(tail)) {
          const child = children.get(tail)?.[0];
          if (!child) break;
          tail = child.id;
        }
        const last = rowFor(tail);
        if (last && last.getBoundingClientRect().bottom <= bottom) row = last;
        else if (row.getBoundingClientRect().bottom <= top) row = rowFor(active.target) ?? row;
      }
      const box = row.getBoundingClientRect();
      const inset = mark === "layer-after" ? box.bottom - bottom : top - box.top;
      // The target's parent determines the indent, even on a descendant's edge.
      row.style.setProperty("--layer-drop-depth", String(path(id).length - 1));
      row.style.setProperty("--layer-drop-inset", Math.max(0, inset) + "px");
    }
    row.classList.add(mark);
    return () => {
      row.classList.remove(mark);
      row.style.removeProperty("--layer-drop-depth");
      row.style.removeProperty("--layer-drop-inset");
    };
  });
  function rows(parent: LayerId | null, depth: number, lockedGroup?: Layer): ReactNode[] {
    return [...(children.get(parent) ?? [])].reverse().flatMap((layer) => {
      if (!orderSet.has(layer.id)) return [];
      const index = indexById.get(layer.id)!;
      const isBase = layer.id === materialRoot;
      const isMap = channels.has(layer.id);
      const isSelected = selectedSet.has(layer.id);
      const celId = layer.kind === "raster" ? getCelId(thumbFrame, layer.id) : null;
      const pixels = celId ? thumbDoc.celStore.get(celId) : undefined;
      const playbackVersion = celId && props.agentJob?.kind === "playback" ? display?.celVersion(celId) ?? 0 : 0;
      const drawingHere = markedLayer === layer;
      const access = layer === selected ? currentAccess : null;
      const visible = access?.visible ?? isLayerEffectivelyVisible(doc.layers, index);
      const lockParent = isMap ? layerAncestors(doc.layers, index).slice(1).find(node => node.locked) : lockedGroup;
      const inheritedLock = lockParent
        ? label(`所在组「${lockParent.name}」已锁定`, `Locked by group “${lockParent.name}”`)
        : !layer.locked && access?.locked ? label("关联像素已锁定", "Linked pixels are locked") : "";
      const inheritedAlpha = !layer.alphaLock && access?.alphaLock
        ? label("关联像素的透明度已锁定", "Linked pixels have Alpha Lock") : "";
      const lockAction = (layer.locked ? label("解锁 ", "Unlock ") : label("锁定 ", "Lock ")) + layer.name;
      const renaming = props.renamingLayer === layer.id;
      const row = <div key={layer.id} className={"layer-row" + (isSelected ? " selected" : "") + (layer.id === selected.id ? " current" : "")
        + (isBase ? " material-base-row" : isMap ? " material-map-row" : "")
        + (visible ? "" : " hidden-layer") + (layer.id === candidate ? " layer-search-hit" : "")}
        data-agent-drawing={drawingHere || undefined} data-agent-frame={drawingHere ? target?.frameIndex : undefined}
        data-sort-key={layer.id} data-selected={isSelected} onContextMenu={(event) => {
          event.preventDefault(); if (!isSelected) selectLayer(layer.id); showMenu({ x: event.clientX, y: event.clientY }, layerMenu(layer));
        }}>
        <IconButton icon={layer.visible ? Eye : EyeOff} title={(layer.visible ? label("隐藏 ", "Hide ") : label("显示 ", "Show ")) + layer.name}
          click={(event) => {
            if (!props.settleLayerEdit()) return;
            if (event.altKey) solo(layer.id);
            else edit((doc) => tryUpdateLayer(doc, layer.id, { visible: !layer.visible }));
          }} />
        {depth > 0 && <span aria-hidden className="layer-indent" style={{ width: `calc(${depth} * var(--layer-step))` }} />}
        {(layer.kind === "group" || isBase) && !filtering && <button type="button" className="icon-button layer-expand"
          aria-expanded={expanded.has(layer.id)}
          aria-label={(expanded.has(layer.id) ? label("收起 ", "Collapse ") : label("展开 ", "Expand ")) + (isBase ? label("PBR 通道", "PBR channels") : layer.name)}
          data-tip={isBase ? label("PBR 通道", "PBR channels") : layer.name}
          onClick={() => toggleGroup(layer.id)}>
          <CollapseChevron open={expanded.has(layer.id)} />
        </button>}
        <button type="button" className={renaming ? "layer-select renaming" : "layer-select"} aria-current={layer.id === selected.id} title={layer.name}
          aria-description={[drawingHere && agentHint, layer.locked && label("图层已锁定", "Layer locked"), inheritedLock,
            layer.alphaLock ? label("透明度已锁定", "Alpha Lock") : inheritedAlpha].filter(Boolean).join(" · ") || undefined}
          onPointerDown={(event) => {
            if (!filtering && !isMap && !(selectedIds.includes(layer.id) && (outside || selectedIds.some(id => channels.has(id))))) {
              layerSort.start(event, layer.id);
            }
          }}
          onClick={(event) => {
            if (filtering) setCursor(layer.id);
            selectLayer(layer.id, event.ctrlKey || event.metaKey, event.shiftKey, rangeOrder);
          }} onDoubleClick={() => props.renameLayer(layer.id)}>
          <span className="layer-thumb checker checker-slate">
            {layer.kind === "group" ? layer.groupMode === "slot" ? <Shirt size={14} /> : expanded.has(layer.id) ? <FolderOpen size={14} /> : <Folder size={14} />
              : layer.kind === "reference" ? <Image size={14} />
                : layer.kind === "tilemap" ? <Grid3X3 size={14} />
                : <LayerThumbnail width={doc.width} height={doc.height} pixels={pixels ?? null} playbackVersion={playbackVersion} />}</span>
          {layer.clippingMask && <CornerDownRight className="layer-mark" size={12} aria-label={label("剪贴蒙版", "Clipping mask")} />}
          {!renaming && <span className="layer-name">{layer.name}</span>}
          {isBase && !renaming && <span className="layer-pbr-mark" aria-hidden>PBR</span>}
          {drawingHere && target && !renaming && <span className="layer-agent-pen" aria-hidden data-tip={agentHint}>
            <Pencil size={12} />{target.frameIndex !== frame && target.frameIndex + 1}
          </span>}</button>
        {renaming && <LayerNameInput layer={layer} order={order} edit={edit} renameLayer={props.renameLayer}
          finish={() => closeSearch(true)} />}
        {Boolean(layer.liveFx?.length) && <IconButton icon={Sparkles} className="layer-mark"
          title={label("实时图层特效 · ", "Live effects · ") + layer.name} active={layer.liveFx!.some(({ enabled }) => enabled)}
          click={() => props.openFx(layer.id)} />}
        {(layer.kind === "raster" || (layer.kind === "tilemap" && layer.alphaLock)) && <IconButton icon={Grid2X2} active={layer.alphaLock} className={inheritedAlpha ? "layer-protected" : ""}
          title={"Alpha Lock · " + layer.name + (inheritedAlpha ? " · " + inheritedAlpha : "")}
          click={() => { if (props.settleLayerEdit()) edit((doc) => tryUpdateLayer(doc, layer.id, { alphaLock: !layer.alphaLock })); }} />}
        <IconButton icon={layer.locked || inheritedLock ? Lock : LockOpen} active={layer.locked}
          className={inheritedLock && !layer.locked ? "layer-protected" : ""}
          title={inheritedLock ? lockAction + " · " + inheritedLock : lockAction}
          click={() => { if (props.settleLayerEdit()) edit((doc) => tryUpdateLayer(doc, layer.id, { locked: !layer.locked })); }} />
      </div>;
      return expanded.has(layer.id) ? [row, ...rows(layer.id, depth + 1, layer.kind === "group" && layer.locked ? layer : lockedGroup)] : [row];
    });
  }
  const ref = selected.refImage;
  const refProtected = !!ref && !canTransformReference(doc, selectedIndex);
  return <section className="inspector-card layers-card">
    <header><h2><Layers />{label("图层", "Layers")}</h2><span className="spacer" />
      <IconButton icon={Search} className="layer-search-toggle" title={label("搜索图层", "Search layers")} active={search !== null}
        click={() => {
          if (search !== null) return closeSearch();
          setFocusSearch(true);
          props.patchLayerList({ layerSearch: "" });
        }} />
      <IconButton icon={Pin} className="layer-pin" title={label("固定图层面板", "Pin layers")} active={layout.pinned}
        click={() => adjust({ pinned: !layout.pinned })} />
      <IconButton icon={layout.maximize ? Minimize2 : Maximize2} title={layout.maximize ? label("还原图层面板", "Restore layers") : label("最大化图层面板", "Maximize layers")}
        click={() => adjust({ maximize: !layout.maximize })} />
      <IconButton icon={Plus} title={[label("新建图层", "New layer"), props.shortcut("layer")].filter(Boolean).join(" · ")}
        disabled={overLimit} click={() => props.appendLayer()} />
      <IconButton icon={Folder} title={label("新建图层组", "New layer group")} disabled={overLimit} click={() => props.appendLayer(true)} />
      <IconButton icon={ImagePlus} title={label("导入参考图层", "Import reference layer")} disabled={overLimit} click={() => source.current?.click()} />
      <IconButton popup="menu" icon={Ellipsis} title={label("图层菜单", "Layer menu")} click={(event) => showMenu(event.currentTarget, [
        ...layerMenu(selected), null,
        { text: label("固定图层面板", "Pin layers"), checked: layout.pinned, action: () => adjust({ pinned: !layout.pinned }) },
        { text: label("合并可见图层", "Merge visible layers"), action: () => props.runLayerCommand("visible"), disabled: !props.layerCommands.visible },
        { text: label("拼合图像", "Flatten image"), action: () => props.runLayerCommand("flatten"), disabled: !props.layerCommands.flatten },
      ])} /></header>
    {search !== null && <div className="layer-search">
      <SearchField autoFocus={focusSearch} ariaLabel={label("按名称搜索图层", "Find layer by name")} placeholder={label("搜索图层…", "Find layer…")}
        value={search} onChange={(value) => { props.patchLayerList({ layerSearch: value }); setCursor(null); }} onClose={() => closeSearch()} onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
          if (!candidate) return;
          if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            e.preventDefault();
            setCursor(matches[(matchIndex + (e.key === "ArrowUp" ? -1 : 1) + matches.length) % matches.length]);
          }
          if (e.key === "Enter") { e.preventDefault(); selectLayer(candidate); closeSearch(true); }
        }} />
      {matches.length > 1 && <span className="layer-search-count" role="status"
        aria-label={label(`第 ${matchIndex + 1} 个，共 ${matches.length} 个`, `Match ${matchIndex + 1} of ${matches.length}`)}>
        {matchIndex + 1}/{matches.length}</span>}
      {filtering && outside > 0 && <IconButton icon={Focus} className="layer-reveal" title={revealTitle} click={() => closeSearch(true)}>
        {outside}</IconButton>}
    </div>}
    {!filtering && outside > 0 && <button type="button" className="pp-panel-btn layer-reveal" onClick={() => closeSearch(true)}>
      <Focus size={13} aria-hidden />{revealTitle}</button>}
    {multi && !outside && <div className="layer-batch">
      <span>{selectedIds.length} {label("层", "layers")}</span>
      <IconButton icon={groupsOnly ? Ungroup : Group} title={groupsOnly ? label("解组", "Ungroup layers") : label("编组", "Group layers")}
        disabled={groupsOnly ? !props.layerCommands.ungroup : !props.layerCommands.group}
        click={() => layerAction(groupsOnly ? "ungroup" : "group")} />
      <IconButton icon={Move} title={label("移动所选图层", "Move selected layers")} click={props.moveTool} />
      <IconButton icon={Copy} title={label("复制所选图层", "Duplicate selected")} disabled={!props.layerCommands.duplicate} click={() => layerAction("duplicate")} />
      <IconButton icon={roots.every((node) => node.visible) ? EyeOff : Eye} title={label("显示或隐藏所选图层", "Toggle selected visibility")} click={() => layerAction("visible")} />
      <IconButton icon={roots.every((node) => node.locked) ? LockOpen : Lock} title={label("锁定或解锁所选图层", "Toggle selected locks")} click={() => layerAction("locked")} />
      <IconButton icon={Trash2} title={props.layerCommands.materialProtected ? t("layer.materialDelete") : label("删除所选图层", "Delete selected")}
        disabled={!props.layerCommands.remove} click={() => layerAction("delete")} />
    </div>}
    <div className="layer-list" ref={list} data-sort-list onClickCapture={layerSort.guardClick}>
      {rows(null, 0)}
      {filtering && order.length === 0 && <span className="empty-layers" role="status">{label("没有匹配的图层", "No matching layers")}</span>}
    </div>
    {!multi && !filtering && !outside && <div className="layer-controls">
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
          onChange={(blendMode) => edit((doc) => tryUpdateLayer(doc, selected.id, { blendMode }))} />
        <span className="spacer" /><IconButton icon={ArrowUp} title={label("图层上移", "Move layer up")} disabled={selectionAt < 0 || selectionAt >= siblings.length - 1} click={() => shift(1)} />
        <IconButton icon={ArrowDown} title={label("图层下移", "Move layer down")} disabled={selectionAt <= 0} click={() => shift(-1)} /></div>
      <Opacity key={selected.id} layer={selected} edit={edit} preview={setOpacityDraft} />
      {ref && <details className="reference-options"><summary>{label("参考图位置与缩放", "Reference position and scale")}</summary>
        <div className="reference-fields">{(["x", "y", "scale"] as const).map((key) => <label key={key}>{key === "scale" ? label("倍率", "Scale") : key.toUpperCase()}
          <input key={ref[key]} type="number" step="any" aria-label={label("参考图 ", "Reference ") + key} defaultValue={ref[key]}
            disabled={refProtected} title={refProtected ? label("请先显示并解锁参考图及其所在组。", "Show and unlock the reference and its parent groups first.") : undefined}
            onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
            onBlur={(e) => {
              const next = e.currentTarget.valueAsNumber;
              if (Number.isFinite(next) && next !== ref[key] && (key !== "scale" || next > 0)) {
                edit((doc) => tryTransformReferenceLayer(doc, selected.id, { [key]: next }));
              } else e.currentTarget.value = String(ref[key]);
            }} /></label>)}</div>
        <div className="reference-fields">
          <button type="button" className="pp-panel-btn" style={{ flex: 1 }} onClick={() => edit((doc) => tryPlaceReferenceLayer(doc, selected.id, "top"))}>{label("置顶", "Bring to top")}</button>
          <button type="button" className="pp-panel-btn" style={{ flex: 1 }} onClick={() => edit((doc) => tryPlaceReferenceLayer(doc, selected.id, "bottom"))}>{label("置底", "Send to bottom")}</button>
        </div>
      </details>}
    </div>}
    <input type="file" ref={source} accept="image/png,image/jpeg" hidden onChange={(event) => {
      const file = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (file) props.importReference(file);
    }} />
  </section>;
});

// Lazy cards may not exist at mount. Restore once they can be measured, unless
// the user has already started navigating. Scroll offsets live only in this tab.
function rememberPanelScroll(node: HTMLElement, positions: InspectorPositions, key: InspectorTab | "colors") {
  const saved = positions.get(key);
  const save = () => positions.set(key, node.scrollTop);
  let observer: ResizeObserver | undefined;
  function release() {
    observer?.disconnect();
    node.removeEventListener("wheel", release);
    node.removeEventListener("pointerdown", release);
    node.removeEventListener("keydown", release);
  }
  function restore() {
    if (saved === undefined || !node.clientHeight) return;
    const target = typeof saved === "string" ? node.querySelector<HTMLElement>(`[data-inspector-section="${saved}"]`) : null;
    if (typeof saved === "string" && !target) return;
    if (node.querySelector(".panel-loading")) return;
    node.scrollTop = typeof saved === "number" ? saved
      : target!.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop;
    save();
    release();
  }
  if (saved !== undefined) {
    observer = new ResizeObserver(restore);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("wheel", release, { passive: true });
    node.addEventListener("pointerdown", release);
    node.addEventListener("keydown", release);
    restore();
  }
  node.addEventListener("scroll", save, { passive: true });
  return () => {
    node.removeEventListener("scroll", save);
    release();
  };
}

// A navigation request survives inspector remounts in the document view.
const revealedLocations = new WeakSet<NonNullable<PanelProps["locatedLayer"]>>();

export function Inspector(props: PanelProps) {
  const { doc, frame, pixels, variant, blankPreview, litPreview, valueCheck, themeChecker, tab, selectTab, locale } = props;
  const { layout, adjust } = props;
  const maximized = tab === "paint" && layout.maximize;
  const pinned = layout.pinned || maximized;
  const [pickerTarget, setPickerTarget] = useState<ColorPickerTarget>("foreground");
  const foregroundRamp = useRampAnchor(props.fg);
  const backgroundRamp = useRampAnchor(props.bg);
  const rampAnchor = pickerTarget === "foreground" ? foregroundRamp : backgroundRamp;
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const [dollCollapsed, setDollCollapsed] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const colorsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (tab !== "paint") return;
    // LayersCard has already revealed the requested row. On short windows
    // that also scrolls this outer pane, before its scroll listener is bound.
    if (props.renamingLayer || (props.locatedLayer && !revealedLocations.has(props.locatedLayer))) {
      props.scrollPositions.set(tab, contentRef.current!.scrollTop);
      if (props.locatedLayer) revealedLocations.add(props.locatedLayer);
    }
  }, [tab, props.renamingLayer, props.locatedLayer, props.scrollPositions]);
  useLayoutEffect(() => {
    const main = rememberPanelScroll(contentRef.current!, props.scrollPositions, tab);
    const colors = colorsRef.current && pinned && !maximized
      ? rememberPanelScroll(colorsRef.current, props.scrollPositions, "colors") : undefined;
    return () => { main(); colors?.(); };
  }, [tab, props.scrollPositions, pinned, maximized]);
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
    { value: "light" as const, label: doc.material3d ? label("材质", "Material") : t("inspector.lighting"), icon: <Sun size={12} /> },
  ];
  return <aside className={"inspector" + (maximized ? " layers-maximized" : "")} aria-label={label("检查器", "Inspector")}>
    <LayoutHandle size="width" title={label("调整侧栏宽度", "Resize sidebar")} layout={layout} adjust={adjust} />
    <PanelBoundary name={label("预览", "Preview")}>
      <Preview maximized={maximized} agentJob={props.agentJob} scrollPositions={props.scrollPositions} layout={layout} adjust={adjust} frameCache={props.frameCache} doc={doc} frame={frame} pixels={pixels} litPreview={litPreview} variant={variant} blankPreview={blankPreview} valueCheck={valueCheck} themeChecker={themeChecker} />
    </PanelBoundary>
    <SegmentedControl className="inspector-tabs" fullWidth size="md" ariaLabel={label("检查器分页", "Inspector tabs")} value={tab} options={tabs} onChange={selectTab} />
    <div ref={contentRef} key={tab} className={"inspector-content" + (tab === "paint" && pinned ? " layers-pinned" : "")}
      data-auto-layers={!maximized && !layout.layers || undefined} role="tabpanel" id="inspector-panel">
      <div className="inspector-pane">
      {tab === "paint" && <>
        <div ref={colorsRef} className="inspector-colors" data-scroll-more={colorsMore || undefined}>
          <PanelBoundary name={label("调色板", "Palette")}>
            <PaletteCard
              layout={layout} adjust={adjust} locale={locale} paintReady={props.paintReady}
              recentColors={props.recentColors} favorites={props.favorites} favorite={props.favorite}
              addRamp={props.addRamp} setGradientRamp={props.setGradientRamp} setShadingRamp={props.setShadingRamp}
              openColor={props.openColor} doc={doc} edit={props.edit} error={props.error} fg={props.fg} bg={props.bg}
              variant={variant} liveRecolor={props.liveRecolor} setVariant={props.setVariant}
              setLiveRecolor={props.setLiveRecolor} choose={props.choose} editColor={props.editColor}
              selectColor={props.selectColor} editVariant={props.editVariant}
              beginPaletteImport={props.beginPaletteImport} showMenu={props.showMenu}
              frameRef={frameRef} pickerTarget={pickerTarget} setPickerTarget={setPickerTarget} rampAnchor={rampAnchor}
            />
          </PanelBoundary>
        </div>
        {pinned && !maximized && <LayoutHandle size="layers" layout={layout} adjust={adjust} title={label("调整图层面板高度", "Resize layers")} />}
        <PanelBoundary name={label("图层", "Layers")}>
          <LayersCard
            layout={layout} adjust={adjust} locale={locale} shortcut={props.shortcut} agentJob={props.agentJob}
            doc={doc} frame={frame} layer={props.layer} selectedIds={props.selectedIds}
            layerAction={props.layerAction} layerList={props.layerList} layerListState={props.layerListState}
            patchLayerList={props.patchLayerList} layerCommands={props.layerCommands}
            runLayerCommand={props.runLayerCommand} appendLayer={props.appendLayer} moveTool={props.moveTool}
            edit={props.edit} error={props.error} selectLayer={props.selectLayer} openFx={props.openFx}
            renamingLayer={props.renamingLayer} locatedLayer={props.locatedLayer} renameLayer={props.renameLayer}
            importReference={props.importReference} solo={props.solo} settleLayerEdit={props.settleLayerEdit}
            showMenu={props.showMenu} setOpacityDraft={props.setOpacityDraft}
          />
        </PanelBoundary>
      </>}
      <Suspense fallback={<p className="panel-loading" role="status">{label("正在加载…", "Loading…")}</p>}>
        {tab === "engine" && <>
          <LazyEngine {...props.engine} doc={doc} frameIndex={frame} previewPixels={pixels} />
          <LazyPaperDoll doc={doc} variantId={variant} collapsed={dollCollapsed} onCollapsedChange={setDollCollapsed}
            frameIndex={frame} selectedFrameIds={props.engine.selectedFrameIds} onBeginFrameEdit={props.engine.onBeginFrameEdit}
            onChange={props.onPaperDoll} onExport={props.exportSlots} locale={locale} />
        </>}
        {tab === "tile" && props.tile}
        {tab === "light" && props.lighting}
      </Suspense>
      </div>
    </div>
  </aside>;
}
