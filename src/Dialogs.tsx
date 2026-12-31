import { useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import {
  AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowDownLeft, ArrowDownRight, ArrowLeft,
  ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, CircleDot, FolderOpen,
  Grid2X2, Image, Layers, Maximize2, Palette, Repeat2, Scissors, SlidersHorizontal, Sparkles,
  SunMedium, Type, Wand2,
} from "lucide-react";
import { Dialog, label, templateOptions } from "./ui";
import { confirmationEvents, useConfirmationGuard, useConfirmFocus } from "./components/confirmation";
import type { Answer, CloseRecovery } from "./app/model";
import { clamp } from "./app/model";
import type { TemplateKind } from "./ui";
import {
  ColorChipInput, FillSlider, ScrubNumber, SegmentedControl, ToggleSwitch, VisualSelect,
} from "./components/ui/Controls";
import { AspectPreview, NeighborGlyph, OutlinePlacementGlyph } from "./components/ui/PixelGlyphs";
import { TemplateCard } from "./components/ui/TemplateCard";
import { DimensionPair, PixelInput, ReframePreview } from "./components/CanvasDimensions";
import { canvasSizeError, TEMPLATE_SIZE, validSide } from "./core/canvasSize";
import { getAutoTileLayout } from "./core/tiles/autotile";
import { Artwork } from "./Artwork";
import { CreationPreview } from "./components/CreationPreview";
import type { PreviewEdit, PreviewSource } from "./components/CreationPreview";
import { recolorStats } from "./core/palette/ops";
import { pixelFonts } from "./core/drawing/pixelFonts";
import { parseBrushRamp } from "./core/drawing/brushPresets";
import { tryNormalizeColor } from "./core/colorInput";
import { AppError, toAppError, type Result } from "./core/errors";
import { toUserMessage } from "./core/errorMessages";
import { validatePixelTextSize, rasterizePixelTextResult, renderPixelTextMask } from "./core/drawing/pixelText";
import type { PixelTextOptions, PixelTextRaster } from "./core/drawing/pixelText";
import { tryRunRasterJob } from "./core/fx/rasterRunner";
import type { OperationKind, OperationValues } from "./core/fx/rasterJob";
import { filterAccess, filterDefaults } from "./core/fx/rasterJob";
import { rasterScope, rasterTargets } from "./core/selection/rasterTargets";
import { formatColor, packRgba, parseColor, tryParseColor, unpackRgba } from "./core/palette/color";
import { tryExtractPaletteFromPixels } from "./core/palette/ops";
import type { BatchCelOperation, BatchCelScope } from "./core/selection/batchTransform";
import type { SelectionStrokePlacement } from "./core/selection/modify";
import { t } from "./core/i18n";
import type { DefaultCanvas } from "./core/settings";
import { MAX_SIDE } from "./core/types";
import type { LiveLayerFx, PixelDocument, Pixels, Point, SelectionMask } from "./core/types";
import { planFrameAlignment, type GroundAlignMode, type PositionPlan } from "./core/timeline/ops";
import { usePositionReview } from "./components/PositionReview";
import {
  tryDetectSheetGridRects, tryDetectSmartSheetRects, gridRemainder,
  tryReadSheetImage, sliceFramePixels, trySliceSheetToDocument, SMART_FRAME_MS,
} from "./core/sheetSlicer";
import { recordDiagnostic } from "./core/diagnostics";
export type { OneOffExport } from "./dialogs/ExportDialog";

type Buttons = { cancel: () => void };
const anchorNames: readonly (readonly [string, string])[] = [
  ["左上", "Top left"], ["上方居中", "Top center"], ["右上", "Top right"],
  ["左侧居中", "Middle left"], ["中心", "Center"], ["右侧居中", "Middle right"],
  ["左下", "Bottom left"], ["下方居中", "Bottom center"], ["右下", "Bottom right"],
];
const anchorIcons = [ArrowUpLeft, ArrowUp, ArrowUpRight, ArrowLeft, CircleDot, ArrowRight, ArrowDownLeft, ArrowDown, ArrowDownRight];

function FormFooter({ cancel, label: submit = label("应用", "Apply"), disabled }: Buttons & { label?: string; disabled?: boolean }) {
  return <div className="dialog-footer"><button type="button" className="secondary" onClick={cancel}>{t("common.cancel")}</button>
    <button type="submit" className="primary" disabled={disabled}>{submit}</button></div>;
}

export function SizeDialog({ doc, defaults, initialName, chooseTemplate, createMaterial, cancel, apply }: Buttons & {
  doc?: PixelDocument;
  defaults?: DefaultCanvas;
  initialName?: string;
  chooseTemplate?: (template: TemplateKind, name: string) => void;
  createMaterial?: (name: string, width: number, height: number, tile: number) => void;
  apply: (width: number, height: number, name: string, anchor: Point) => void;
}) {
  const [customName, setCustomName] = useState<string>();
  const [size, setSize] = useState([doc?.width ?? defaults?.width ?? 32, doc?.height ?? defaults?.height ?? 32]);
  const [template, setTemplate] = useState<TemplateKind>();
  const [project, setProject] = useState<"canvas" | "surface" | "atlas">("canvas");
  const [tileSize, setTileSize] = useState(16);
  const [anchorIndex, setAnchorIndex] = useState(4);
  const anchor = { x: anchorIndex % 3, y: Math.floor(anchorIndex / 3) };
  const [w, h] = template ? TEMPLATE_SIZE[template] : size;
  const unit = doc?.material3d?.atlas ? doc.material3d.tileSize : project === "atlas" ? tileSize : 0;
  const issue = useMemo(() => canvasSizeError(w, h, doc), [doc, w, h]) ||
    (unit && (w % unit || h % unit) ? label("宽高须为单格尺寸的整数倍。", "Width and height must be multiples of the tile size.") : null);
  const templates = templateOptions().filter(([kind]) => kind !== "sprite");
  const fallback = project === "surface" ? label("未命名材质", "Untitled material")
    : project === "atlas" ? label("未命名材质图集", "Untitled material atlas")
    : templates.find(([kind]) => template === kind)?.[1] ?? initialName ?? t("document.untitled");
  const name = customName ?? fallback;

  return <Dialog className="pp-size-dialog" title={doc ? label("调整画布尺寸", "Resize canvas") : t("document.new")}
    icon={doc ? Maximize2 : Sparkles} close={cancel}>
    <form className="dialog-form" onSubmit={event => {
      event.preventDefault();
      if (issue) return;
      const title = name.trim() || fallback;
      if (project !== "canvas" && createMaterial) createMaterial(title, w, h, unit);
      else if (template && chooseTemplate) chooseTemplate(template, title);
      else apply(w, h, title, anchor);
    }}>
      {!doc && createMaterial && <SegmentedControl fullWidth ariaLabel={label("工程类型", "Project type")} value={project}
        options={[{ value: "canvas", label: label("像素画", "Pixel art") },
          { value: "surface", label: label("3D 材质", "3D material") },
          { value: "atlas", label: label("3D 材质图集", "3D atlas") }]}
        onChange={kind => { setProject(kind); setTemplate(undefined); }} />}
      {!doc && <label>{label("工程名称", "Project name")}<input data-initial-focus value={name} maxLength={128}
        onChange={e => setCustomName(e.currentTarget.value)} /></label>}
      <div className="pp-size-hero">
        <div className="pp-size-left">
          <span className="pp-section-caption pp-size-heading">
            {template ? label("模板固定尺寸", "Fixed template size") : label("画布尺寸", "Canvas dimensions")}
            {template && <button type="button" onClick={() => setTemplate(undefined)}>{label("自定义", "Custom")}</button>}
          </span>
          <DimensionPair key={template ?? "custom"} w={w} h={h} fixed={!!template}
            names={[label("宽度（px）", "Width (px)"), label("高度（px）", "Height (px)")]}
            change={(width, height) => setSize([width, height])}
            presets={doc ? undefined : n => { setTemplate(undefined); setSize([n, n]); }} />
        </div>
        {issue ? <div className="field-error" role="alert">{issue}</div>
          : doc ? <ReframePreview doc={doc} w={w} h={h} anchor={anchor} /> : <AspectPreview width={w} height={h} />}
      </div>
      {doc && <div className="anchor-row">
        <div className="anchors" aria-label={label("画布锚点", "Canvas anchor")}>{anchorIcons.map((Icon, i) =>
          <button key={i} type="button" aria-label={label(...anchorNames[i])} data-tip={label(...anchorNames[i])} aria-pressed={i === anchorIndex}
            onClick={() => setAnchorIndex(i)}><Icon size={15} /></button>)}</div>
        <p>{label("锚点 · ", "Anchor · ")}{label(...anchorNames[anchorIndex])}<br /><span>{label("应用到所有帧和图层", "Applies to all frames and layers")}</span></p>
      </div>}
      {project === "atlas" && <div className="form-row">
        <NumberField label={label("单格边长", "Tile size")} value={tileSize} change={setTileSize} min={1} max={1024} unit="px" />
        {!issue && <span className="mono">{w / tileSize} × {h / tileSize} {label("格", "tiles")}</span>}
      </div>}
      {!doc && chooseTemplate && project === "canvas" && <>
        <span className="pp-section-caption">{label("模板", "Templates")}</span>
        <div className="pp-template-grid" aria-label={label("模板", "Templates")}>
          {templates.map(([kind]) => (
            <TemplateCard key={kind} kind={kind} pressed={template === kind}
              onSelect={() => setTemplate(template === kind ? undefined : kind)} />
          ))}
        </div>
      </>}
      <FormFooter cancel={cancel} disabled={!!issue} label={doc ? label("应用尺寸", "Apply size")
        : project === "canvas" ? label("创建画布", "Create canvas") : label("创建材质", "Create material")} />
    </form>
  </Dialog>;
}

export function TextDialog({ title, label: fieldLabel, value, cancel, apply, rampFallback }: Buttons & {
  title: string; label: string; value: string; apply: (value: string) => void; rampFallback?: string;
}) {
  const [text, setText] = useState(value);
  const ramp = rampFallback ? parseBrushRamp(text) : null;
  const error = ramp?.invalid
    ? label(`「${ramp.invalid.slice(0, 16)}」应为 6 或 8 位 HEX 色值。`, `Invalid “${ramp.invalid.slice(0, 16)}”. Use 6 or 8 hex digits.`)
    : ramp?.colors.length === 1 ? label("请至少输入两种颜色，或留空。", "Enter at least two colors or leave empty.") : null;
  const disabled = !!error || (!ramp && !text.trim());
  return <Dialog title={title} close={cancel}><form className="dialog-form" onSubmit={(event) => {
    event.preventDefault();
    if (!disabled) apply(text.trim());
  }}><label>{fieldLabel}<input data-initial-focus value={text} maxLength={ramp ? 8192 : 128} required={!ramp} aria-invalid={!!error}
    onChange={(event) => setText(event.currentTarget.value)} /></label>
    {error ? <output className="field-error" role="alert">{error}</output>
      : ramp && (ramp.colors.length ? <div className="ramp-preview checker checker-slate">
        {ramp.colors.map((color, i) => <i key={i} style={{ backgroundColor: color }} title={color} />)}
      </div> : <small>{rampFallback}</small>)}
    <FormFooter cancel={cancel} disabled={disabled} /></form></Dialog>;
}

function NumberField({ label: text, value, change, min, max, step = 1, unit }: {
  label: string; value: number; change: (value: number) => void; min: number; max: number; step?: number; unit?: string;
}) {
  return <label>{text}<ScrubNumber ariaLabel={text} unit={unit} min={min} max={max} step={step} value={value} onChange={change} /></label>;
}

function Check({ label: text, checked, change }: { label: string; checked: boolean; change: (value: boolean) => void }) {
  return <ToggleSwitch label={text} checked={checked} onChange={change} />;
}

function fitPreviewFrame(width: number, height: number) {
  return { aspectRatio: `${width} / ${height}`, width: `min(100cqw, ${100 * width / height}cqh)` };
}

const operationLabels: Record<OperationKind, readonly [string, string]> = {
  outline: ["自动描边", "Outline"],
  dropShadow: ["像素投影", "Drop shadow"],
  quantize: ["颜色量化到调色板", "Quantize to palette"],
  shear: ["像素错切", "Pixel shear"],
  isoCube: ["2:1 等距立方体 / 菱形模板", "2:1 Isometric cube / diamond"],
  hsv: ["HSV 色彩调整", "Adjust HSV"],
  contrast: ["亮度与对比度", "Brightness & contrast"],
  replace: ["颜色替换", "Replace color"],
  offset: ["画布循环偏移", "Wrap offset"],
  trim: ["自动裁切透明边缘", "Trim transparent edges"],
  scale: ["整图缩放", "Scale image"],
  template: ["新建 Auto-Tile 模板", "New autotile template"],
};
function Options({ label: text, value, options, change }: {
  label: string; value: string; options: [string, string][]; change: (value: string) => void;
}) {
  if (options.length <= 3) {
    return <label>{text}<SegmentedControl fullWidth size="md" ariaLabel={text} value={value}
      options={options.map(([id, name]) => ({ value: id, label: name }))} onChange={change} /></label>;
  }
  return <label>{text}<VisualSelect size="md" ariaLabel={text} value={value}
    options={options.map(([id, name]) => ({ value: id, label: name }))} onChange={change} /></label>;
}

function RasterScopeNotice({ targets, ignoresSelection }: {
  targets: ReturnType<typeof rasterTargets> | null; ignoresSelection?: boolean;
}) {
  if (!targets) return null;
  const { ids, skipped, skippedAlpha, linkedOutside } = targets;
  const notes: string[] = [];
  if (!ids.length && !skipped) notes.push(label("范围内没有栅格单元格。", "No raster cels in this range."));
  if (skippedAlpha) notes.push(label(`透明度锁定，跳过 ${skippedAlpha} 个单元格。`,
    `Skipping ${skippedAlpha} ${skippedAlpha === 1 ? "cel" : "cels"} with Alpha Lock.`));
  if (skipped > skippedAlpha) notes.push(label(`跳过 ${skipped - skippedAlpha} 个受保护的单元格。`,
    `Skipping ${skipped - skippedAlpha} protected ${skipped - skippedAlpha === 1 ? "cel" : "cels"}.`));
  if (linkedOutside) notes.push(label(`范围外的 ${linkedOutside} 个关联单元格会同步更新。`,
    `${linkedOutside} linked ${linkedOutside === 1 ? "cel" : "cels"} outside the range will also update.`));
  if (ids.length && ignoresSelection) notes.push(label("按整个单元格处理，忽略像素选区。", "Edits whole cels, ignoring the pixel selection."));
  return notes.length ? <small role="status">{notes.join(" ")}</small> : null;
}

function operationError(kind: OperationKind, values: OperationValues, doc?: PixelDocument) {
  const colors = kind === "replace" ? [values.source, values.color]
    : kind === "isoCube" ? [values.source]
    : kind === "dropShadow" || (kind === "outline" && !values.mode.startsWith("selective")) ? [values.color] : [];
  if (colors.some(hex => !/^#?[a-f\d]{6}([a-f\d]{2})?$/i.test(hex))) {
    return label("请输入 6 或 8 位 HEX 色值。", "Enter a HEX color with 6 or 8 digits.");
  }
  if (!doc) return null;
  if (kind === "isoCube") {
    if (values.a % 2 || values.a < 8 || values.a > doc.width) {
      return label("菱形宽度须为不小于 8 且不超过画布宽度的偶数。", "Use an even width from 8 px up to the canvas width.");
    }
    if (values.b + 2 * Math.floor(values.a / 4) > doc.height) {
      return label("高度超出画布，请减小宽度或挤出高度。", "Too tall for the canvas. Reduce the width or height.");
    }
  }
  if (kind === "quantize" && !doc.palette.some(hex => parseColor(hex) & 255)) {
    return label("调色板至少需要一种可见颜色。", "Add a visible palette color first.");
  }
  if (kind === "scale" && values.mode === "e2x" && Math.max(doc.width, doc.height) * 2 > MAX_SIDE) {
    return label(`放大后边长超过 ${MAX_SIDE} px。`, `Scaled size exceeds ${MAX_SIDE} px.`);
  }
  return null;
}

export function OperationDialog({ kind, preview, fg, bg, cancel, apply, selection }: Buttons & {
  kind: OperationKind; preview?: PreviewSource; fg: string; bg: string; selection: SelectionMask; apply: (operation: OperationValues) => void;
}) {
  const doc = preview?.doc;
  const [values, setValues] = useState<OperationValues>(() => kind === "outline" || kind === "replace" ? filterDefaults(kind, fg, bg) : ({
    a: kind === "scale" ? (doc?.width ?? 32)
      : kind === "template" ? 16
      : kind === "isoCube" ? Math.min(doc?.width ?? 32, Math.max(8, Math.floor((doc?.width ?? 32) * 0.75 / 2) * 2))
      : kind === "shear" ? 4
      : kind === "dropShadow" ? 1
      : kind === "quantize" ? 64
      : 0,
    b: kind === "scale" ? (doc?.height ?? 32)
      : kind === "isoCube" ? Math.max(0, Math.min(64, Math.floor((doc?.height ?? 32) * 0.35)))
      : kind === "dropShadow" ? 1
      : 0,
    c: kind === "dropShadow" ? 55 : kind === "isoCube" ? 1 : 0,
    mode: kind === "template" ? "blob16"
      : kind === "quantize" ? "bayer4"
      : kind === "shear" ? "bottom"
      : "nearest",
    scope: kind === "offset" && doc?.material3d && !doc.material3d.atlas ? "doc" : "cel",
    source: fg,
    color: kind === "dropShadow" ? "#141020" : bg,
  }));
  const access = kind === "scale" || kind === "trim" || kind === "template" ? null : filterAccess(kind, values.mode);
  const targets = useMemo(() => {
    if (!doc || !access) return null;
    const plan = rasterTargets(doc, rasterScope(values.scope), access, "filter");
    // An isometric template can create an empty cel but cannot bypass a shared lock.
    return kind === "isoCube" && !plan.references ? null : plan;
  }, [doc, kind, values.scope, access]);
  const outW = values.mode === "e2x" && doc ? doc.width * 2 : values.a;
  const outH = values.mode === "e2x" && doc ? doc.height * 2 : values.b;
  const scaleIssue = useMemo(() => kind === "scale" ? canvasSizeError(outW, outH, doc) : "", [kind, doc, outW, outH]);
  const layout = getAutoTileLayout(values.mode === "blob47" ? "blob47" : "blob16");
  const maxTile = Math.floor(MAX_SIDE / Math.max(layout.columns, layout.rows));
  let sizeIssue = "";
  if (kind === "scale") {
    sizeIssue = values.mode === "e2x" && (outW > MAX_SIDE || outH > MAX_SIDE)
      ? label(`Scale2x 要求原图每边不超过 ${MAX_SIDE / 2} px，输出上限为 ${MAX_SIDE} px。`,
        `Scale2x requires sides up to ${MAX_SIDE / 2} px. Output limit per side is ${MAX_SIDE} px.`)
      : scaleIssue;
  } else if (kind === "template" && (!validSide(values.a) || values.a > maxTile)) {
    sizeIssue = label(`瓦片边长须为 1–${maxTile} px 的整数。`, `Enter a whole tile size from 1 to ${maxTile} px.`);
  }
  const invalid = sizeIssue || operationError(kind, values, doc);
  const blocked = !!invalid || (targets !== null && !targets.ids.length);
  const wholeCel = values.scope !== "cel" || kind === "offset" || kind === "isoCube";
  const edit = useMemo<PreviewEdit | null>(() => blocked || kind === "scale" || kind === "trim" || kind === "template" ? null
    : { type: "filter", kind, values, targets, mask: wholeCel ? null : selection },
  [blocked, kind, values, targets, wholeCel, selection]);
  const patch = (fields: Partial<OperationValues>) => setValues((previous) => ({ ...previous, ...fields }));
  const number = (fieldLabel: string, field: "a" | "b" | "c", min: number, max: number, unit?: string) =>
    <NumberField label={fieldLabel} unit={unit} value={values[field]} change={(value) => patch({ [field]: value })} min={min} max={max} />;
  const quickSwatches = [
    { label: label("前景色", "Foreground"), color: fg },
    { label: label("背景色", "Background"), color: bg },
  ];
  const scopes: [string, string][] = [
    ["cel", selection && kind !== "offset" ? label("当前像素选区", "Pixel selection") : label("当前单元格", "Current cel")],
    ["layer", label("当前图层全帧", "Layer · all frames")],
    ["doc", label("整个工程", "Whole project")],
  ];
  const scopeControl = (list = scopes) => (
    <label className="operation-scope">{label("作用范围", "Scope")}<SegmentedControl fullWidth size="sm" ariaLabel={label("作用范围", "Scope")}
      value={values.scope} options={list.map(([id, text]) => ({ value: id, label: text }))} onChange={(scope) => patch({ scope })} /></label>
  );
  const opIcons: Record<OperationKind, typeof Sparkles> = {
    outline: Sparkles, dropShadow: Layers, quantize: Palette, shear: SlidersHorizontal, isoCube: Grid2X2,
    hsv: SlidersHorizontal, contrast: SunMedium, replace: Palette,
    offset: Repeat2, trim: Scissors, scale: Maximize2, template: Grid2X2,
  };
  const shadowDirs: readonly (readonly [number, number, typeof ArrowUpLeft, string])[] = [
    [-1, -1, ArrowUpLeft, label("左上 (-1, -1)", "Top-left (-1, -1)")],
    [0, -1, ArrowUp, label("正上 (0, -1)", "Top (0, -1)")],
    [1, -1, ArrowUpRight, label("右上 (1, -1)", "Top-right (1, -1)")],
    [-1, 0, ArrowLeft, label("正左 (-1, 0)", "Left (-1, 0)")],
    [0, 0, CircleDot, label("居中 (0, 0)", "Center (0, 0)")],
    [1, 0, ArrowRight, label("正右 (1, 0)", "Right (1, 0)")],
    [-1, 1, ArrowDownLeft, label("左下 (-1, 1)", "Bottom-left (-1, 1)")],
    [0, 1, ArrowDown, label("正下 (0, 1)", "Bottom (0, 1)")],
    [1, 1, ArrowDownRight, label("右下 (1, 1)", "Bottom-right (1, 1)")],
  ];
  let content: ReactNode;
  switch (kind) {
    case "dropShadow":
      content = <>
        <div className="shadow-dir-row">
          <div className="shadow-dir-grid" role="group" aria-label={label("快速方向偏移", "Quick shadow direction")}>
            {shadowDirs.map(([dx, dy, Icon, tip], idx) => (
              <button
                key={idx}
                type="button"
                aria-label={tip}
                data-tip={tip}
                aria-pressed={values.a === dx && values.b === dy}
                onClick={() => patch({ a: dx, b: dy })}
              >
                <Icon size={13} aria-hidden="true" />
              </button>
            ))}
          </div>
          <div className="two-fields">
            {number(label("X 偏移", "Offset X"), "a", -16, 16, "px")}
            {number(label("Y 偏移", "Offset Y"), "b", -16, 16, "px")}
          </div>
        </div>
        <div className="two-fields effect-color-row">
          <ColorChipInput label={label("阴影颜色", "Shadow color")} value={values.color}
            quickColors={[{ label: label("深墨色", "Ink shadow"), color: "#141020" }, ...quickSwatches]}
            onChange={(color) => patch({ color })} />
          <FillSlider label={label("不透明度", "Opacity")} min={5} max={100} value={values.c}
            displayValue={`${values.c}%`} onChange={(c) => patch({ c })} />
        </div>
        {scopeControl()}
      </>;
      break;
    case "shear":
      content = <>
        <div className="two-fields">
          {number(label("水平错切", "Skew X"), "a", -64, 64, "px")}
          {number(label("垂直错切", "Skew Y"), "b", -64, 64, "px")}
        </div>
        <label>{label("固定锚点", "Anchor")}<SegmentedControl fullWidth size="sm" ariaLabel={label("固定锚点", "Anchor")}
          value={values.mode}
          options={[
            { value: "bottom", label: label("底部", "Bottom") },
            { value: "center", label: label("中心", "Center") },
            { value: "top", label: label("顶部", "Top") },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        {scopeControl()}
      </>;
      break;
    case "isoCube":
      content = <>
        <p>{label("在当前图层居中绘制，覆盖重叠像素。", "Replaces overlapping pixels in the center of the active layer.")}</p>
        <div className="two-fields">
          {number(label("菱形宽（偶数）", "Tile width (even)"), "a", Math.min(8, doc?.width ?? 8), doc?.width ?? 256, "px")}
          {number(label("挤出高度（0 为平面）", "Height (0 for flat)"), "b", 0, doc?.height ?? 128, "px")}
        </div>
        <ColorChipInput label={label("基色", "Base color")} value={values.source}
          quickColors={quickSwatches} onChange={(source) => patch({ source })} />
        <Check label={label("1 px 深色描边", "1 px dark outline")} checked={values.c !== 0}
          change={(checked) => patch({ c: checked ? 1 : 0 })} />
      </>;
      break;
    case "quantize":
      content = <>
        <label>
          <span className="pp-slider-head">{label("抖动算法", "Dithering")}
            {doc && <small>{label(`当前调色板 · ${doc.palette.length} 色`,
              `Palette · ${doc.palette.length} ${doc.palette.length === 1 ? "color" : "colors"}`)}</small>}
          </span>
          <SegmentedControl fullWidth size="sm" ariaLabel={label("抖动算法", "Dithering")}
            value={values.mode}
            options={[
              { value: "none", label: label("无", "None") },
              { value: "bayer2", label: "Bayer 2×2" },
              { value: "bayer4", label: "Bayer 4×4" },
              { value: "floydSteinberg", label: label("误差扩散", "Diffusion"), title: label("Floyd–Steinberg 误差扩散", "Floyd–Steinberg error diffusion") },
            ]}
            onChange={(mode) => patch({ mode })} />
        </label>
        {values.mode !== "none" && (
          <FillSlider label={label("抖动强度", "Dither strength")} min={0} max={128} value={values.a}
            displayValue={`${Math.round(values.a * 100 / 128)}%`} onChange={(a) => patch({ a })} />
        )}
        {scopeControl()}
      </>;
      break;
    case "outline": {
      const selective = values.mode.startsWith("selective");
      content = <>
        <label>{label("描边位置", "Placement")}<SegmentedControl fullWidth size="md" ariaLabel={label("描边位置", "Placement")}
          value={values.mode}
          options={[
            { value: "outer", label: label("外描边", "Outer"), icon: <OutlinePlacementGlyph mode="outer" /> },
            { value: "inner", label: label("内描边", "Inner"), icon: <OutlinePlacementGlyph mode="inner" /> },
            { value: "selective-outer", label: label("自适应外", "Auto outer"), title: label("自适应外描边", "Auto outer outline"), icon: <OutlinePlacementGlyph mode="selective-outer" /> },
            { value: "selective-inner", label: label("自适应内", "Auto inner"), title: label("自适应内描边", "Auto inner outline"), icon: <OutlinePlacementGlyph mode="selective-inner" /> },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        <div className={selective ? undefined : "two-fields"}>
          <label>{label("连接方式", "Connectivity")}<SegmentedControl fullWidth size="md" ariaLabel={label("连接方式", "Connectivity")}
            value={String(values.a)}
            options={[
              { value: "4", label: label("4 邻域", "4-way"), icon: <NeighborGlyph count={4} /> },
              { value: "8", label: label("8 邻域", "8-way"), icon: <NeighborGlyph count={8} /> },
            ]}
            onChange={(val) => patch({ a: Number(val) })} /></label>
          {!selective && <ColorChipInput label={label("描边颜色", "Outline color")} value={values.color}
            quickColors={quickSwatches} onChange={(color) => patch({ color })} />}
        </div>
        {scopeControl(scopes.slice(0, 2))}
      </>;
      break;
    }
    case "hsv":
      content = <>
        <FillSlider label={label("色相", "Hue")} trackStyle="hue" min={-360} max={360} value={values.a}
          displayValue={`${values.a > 0 ? "+" : ""}${values.a}°`} onChange={(a) => patch({ a })} />
        <FillSlider label={label("饱和度", "Saturation")} trackStyle="saturation" min={-100} max={100} value={values.b}
          displayValue={`${values.b > 0 ? "+" : ""}${values.b}%`} onChange={(b) => patch({ b })} />
        <FillSlider label={label("明度", "Value")} trackStyle="value" min={-100} max={100} value={values.c}
          displayValue={`${values.c > 0 ? "+" : ""}${values.c}%`} onChange={(c) => patch({ c })} />
        {scopeControl()}
      </>;
      break;
    case "contrast":
      content = <>
        <FillSlider label={label("亮度", "Brightness")} trackStyle="value" min={-255} max={255} value={values.a}
          displayValue={`${values.a > 0 ? "+" : ""}${values.a}`} onChange={(a) => patch({ a })} />
        <FillSlider label={label("对比度", "Contrast")} trackStyle="contrast" min={-255} max={255} value={values.b}
          displayValue={`${values.b > 0 ? "+" : ""}${values.b}`} onChange={(b) => patch({ b })} />
        {scopeControl()}
      </>;
      break;
    case "replace":
      content = <>
        <div className="two-fields">
          <ColorChipInput label={label("源色", "Source color")} value={values.source} quickColors={quickSwatches} onChange={(source) => patch({ source })} />
          <ColorChipInput label={label("目标色", "Target color")} value={values.color} quickColors={quickSwatches} onChange={(color) => patch({ color })} />
        </div>
        <FillSlider label={label("色差容差", "Tolerance")} min={0} max={255} value={values.a}
          displayValue={String(values.a)} onChange={(a) => patch({ a })} />
        {scopeControl()}
      </>;
      break;
    case "offset":
      content = <><div className="two-fields">
        {number(label("横向偏移", "Horizontal offset"), "a", -MAX_SIDE, MAX_SIDE, "px")}
        {number(label("纵向偏移", "Vertical offset"), "b", -MAX_SIDE, MAX_SIDE, "px")}
      </div>{scopeControl()}</>;
      break;
    case "trim":
      content = number(label("保留边距", "Keep margin"), "a", 0, MAX_SIDE, "px");
      break;
    case "scale":
      content = <>
        <label>{label("缩放算法", "Algorithm")}<SegmentedControl fullWidth size="md" ariaLabel={label("缩放算法", "Algorithm")}
          value={values.mode}
          options={[{ value: "nearest", label: label("最近邻", "Nearest") }, { value: "e2x", label: "Scale2x (EPX)" }]}
          onChange={(mode) => patch({ mode })} /></label>
        {values.mode !== "e2x" && <DimensionPair w={values.a} h={values.b}
          names={[label("宽度", "Width"), label("高度", "Height")]} change={(a, b) => patch({ a, b })} />}
        {doc && !sizeIssue && <small className="pp-section-caption">{doc.width}×{doc.height} → {outW}×{outH} px</small>}
        {values.mode === "e2x" && doc && <AspectPreview width={outW} height={outH} />}
      </>;
      break;
    case "template":
      content = <>
        <label>{label("地形规格", "Autotile layout")}<SegmentedControl fullWidth size="md" ariaLabel={label("地形规格", "Autotile layout")}
          value={values.mode}
          options={[
            { value: "blob16", label: label("16 格 · 4×4", "16 tiles · 4×4") },
            { value: "blob47", label: label("47 格 · 8×6", "47 tiles · 8×6") },
          ]}
          onChange={(mode) => patch({ mode })} /></label>
        <label>{label("瓦片边长", "Tile size")}<PixelInput name={label("瓦片边长", "Tile size")}
          value={values.a} max={maxTile} change={a => patch({ a })} /></label>
        {!sizeIssue && <small className="pp-section-caption">
          {label("画布", "Canvas")} {layout.columns * values.a}×{layout.rows * values.a} px
        </small>}
      </>;
      break;
  }
  return <Dialog title={label(...operationLabels[kind])} icon={opIcons[kind]} close={cancel} className="creation-dialog">
    {preview && access && <CreationPreview source={preview} edit={edit} />}
    <form className="dialog-form operation-form" onSubmit={(event) => {
    event.preventDefault();
    if (!blocked) apply(values);
  }}>{content}
    {invalid && <output role="alert" className="field-error">{invalid}</output>}
    {selection && kind === "shear" && !wholeCel && <small>{label("仅在选区内错切，超出选区的部分会裁掉。", "Shear is clipped to the pixel selection.")}</small>}
    <RasterScopeNotice targets={targets} ignoresSelection={!!selection && wholeCel} />
    {selection && kind === "isoCube" && !targets && <small role="status">{label("按整个单元格处理，忽略像素选区。", "Edits the whole cel, ignoring the pixel selection.")}</small>}
    <FormFooter cancel={cancel} disabled={blocked} label={kind === "template" ? label("创建模板", "Create template") : label("应用", "Apply")} />
  </form></Dialog>;
}

export function SheetSliceDialog({ defaultFps, initialMode = "grid", cancel, onImport }: Buttons & {
  initialMode?: "grid" | "smart";
  defaultFps: number;
  onImport: (doc: PixelDocument) => void;
}) {
  const [source, setSource] = useState<{
    name: string; width: number; height: number; pixels: Pixels; animation?: "gif" | "animated";
  } | null>(null);
  const [mode, setMode] = useState(initialMode);
  const [cellW, setCellW] = useState(16);
  const [cellH, setCellH] = useState(16);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  const [spacingX, setSpacingX] = useState(0);
  const [spacingY, setSpacingY] = useState(0);
  const [skipEmpty, setSkipEmpty] = useState(true);
  const [frame, setFrame] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const loadId = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  const { rects, issue, remainder } = useMemo(() => {
    if (!source) return { rects: [] };
    const { pixels, width, height } = source;
    if (mode === "grid" && (!validSide(cellW) || !validSide(cellH))) return { rects: [], issue: canvasSizeError(cellW, cellH) };
    const grid = { cellW, cellH, offsetX, offsetY, spacingX, spacingY, skipEmpty };
    const result = mode === "smart" ? tryDetectSmartSheetRects(pixels, width, height)
      : tryDetectSheetGridRects(pixels, width, height, grid);
    if (!result.ok) return { rects: [], issue: result.error.message };
    const rects = result.value;
    return { rects, remainder: mode === "grid" && rects.length ? gridRemainder(pixels, width, height, grid) : undefined };
  }, [source, mode, cellW, cellH, offsetX, offsetY, spacingX, spacingY, skipEmpty]);

  async function loadFile(file: File) {
    const id = ++loadId.current;
    setSource(null);
    setError(null);
    try {
      const result = await tryReadSheetImage(file);
      if (id !== loadId.current) return;
      if (!result.ok) return setError(result.error.message);
      const { width, height, pixels, animation } = result.value;
      const name = file.name.replace(/\.[^.]+$/, "") || "SpriteSheet";
      setSource({ name, width, height, pixels, animation });
      setFrame(0);
      setCellW(height <= 64 ? height : 16);
      setCellH(height <= 64 ? height : 16);
    } catch (err) {
      if (id !== loadId.current) return;
      recordDiagnostic("sheet.decode", err);
      setError(label("无法读取精灵表，请检查图片格式。", "Could not read the sprite sheet. Check the image format."));
    }
  }

  const maxW = rects.length ? Math.max(...rects.map((r) => r.w)) : 0;
  const maxH = rects.length ? Math.max(...rects.map((r) => r.h)) : 0;
  const frameCount = label(`${rects.length} 帧`, rects.length === 1 ? "1 frame" : `${rects.length} frames`);
  const selected = mode === "smart" ? rects[frame] : undefined;
  const omitted = [
    remainder?.right && label(`右侧 ${remainder.right} px`, `${remainder.right} px on the right`),
    remainder?.bottom && label(`底部 ${remainder.bottom} px`, `${remainder.bottom} px at the bottom`),
  ].filter(Boolean).join(label("、", " and "));
  const framePixels = useMemo(() => source && selected
    ? sliceFramePixels(source.pixels, source.width, selected, maxW, maxH) : null, [source, selected, maxW, maxH]);

  return <Dialog title={label("导入精灵表", "Import sprite sheet")} icon={Scissors} close={cancel} className="sheet-slice-dialog">
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (!source || !rects.length) return;
      const result = trySliceSheetToDocument(source.name, source.pixels, source.width, source.height, rects, defaultFps);
      if (!result.ok) return setError(result.error.message);
      try { onImport(result.value); }
      catch (err) {
        recordDiagnostic("sheet.import", err);
        setError(label("无法创建工程，请检查切片后重试。", "Could not create the project. Check the slices and retry."));
      }
    }}>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/apng,.apng,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void loadFile(file);
        }}
      />
      <div className="sheet-slice-body">
        <div className="sheet-slice-controls">
          <button type="button" className="secondary sheet-pick-btn" title={source?.name} onClick={() => fileRef.current?.click()}>
            <FolderOpen size={14} aria-hidden="true" />
            <span>{source?.name ?? label("选择精灵表…", "Choose sprite sheet…")}</span>
            {source && <small>{source.width}×{source.height} px</small>}
          </button>
          <SegmentedControl fullWidth size="md" ariaLabel={label("切分模式", "Slice mode")} value={mode}
            options={[
              { value: "grid", label: label("固定网格", "Grid") },
              { value: "smart", label: label("智能识别", "Smart detect") },
            ]}
            onChange={setMode} />
          {mode === "grid" && <>
            <div className="two-fields">
              <label>{label("单格宽", "Cell W")}<PixelInput name={label("单格宽", "Cell W")} value={cellW} change={setCellW} /></label>
              <label>{label("单格高", "Cell H")}<PixelInput name={label("单格高", "Cell H")} value={cellH} change={setCellH} /></label>
            </div>
            <div className="two-fields">
              <NumberField label={label("X 偏移", "Offset X")} unit="px" value={offsetX} min={0} max={MAX_SIDE} change={setOffsetX} />
              <NumberField label={label("Y 偏移", "Offset Y")} unit="px" value={offsetY} min={0} max={MAX_SIDE} change={setOffsetY} />
            </div>
            <div className="two-fields">
              <NumberField label={label("横向间距", "Space X")} unit="px" value={spacingX} min={0} max={128} change={setSpacingX} />
              <NumberField label={label("纵向间距", "Space Y")} unit="px" value={spacingY} min={0} max={128} change={setSpacingY} />
            </div>
            <Check label={label("跳过空白格", "Skip empty cells")} checked={skipEmpty} change={setSkipEmpty} />
          </>}
          {framePixels && <div className="sheet-frame">
            <div className="checker checker-slate">
              <Artwork pixels={framePixels} width={maxW} height={maxH} maxSide={192} label={label("切片效果", "Sliced frame")} />
            </div>
            <label>{label(`第 ${frame + 1} / ${rects.length} 帧`, `Frame ${frame + 1} / ${rects.length}`)} · {SMART_FRAME_MS} ms
              {rects.length > 1 && <input type="range" min={0} max={rects.length - 1} value={frame}
                aria-label={label("预览帧", "Preview frame")} onChange={(event) => setFrame(event.currentTarget.valueAsNumber)} />}
            </label>
          </div>}
        </div>
        <div className="sheet-slice-output">
          {source && !issue && (
            <div className="sheet-slice-summary">
              {rects.length
                ? `${frameCount} · ${maxW}×${maxH} px`
                : mode === "smart" ? label("没有可切片的非透明像素。", "No visible pixels to slice.")
                : label("没有切片，请调整格宽、格高或偏移。", "No slices found. Adjust cell size or offset.")}
            </div>
          )}
          {omitted && <div role="status" className="pp-size-warning">
            {label(`${omitted} 不足一格，不会导入。`, `Partial cells skipped · ${omitted}.`)}
          </div>}
          {source?.animation && <div role="status" className="pp-size-warning">
            {source.animation === "gif"
              ? label("仅切首帧。完整 GIF 请用「打开或导入」。", "First frame only. Use Open or import for the full GIF.")
              : label("动图仅切首帧。", "Only the first frame is sliced.")}
          </div>}
          {(issue || error) && <p className="field-error" role="alert">{issue ?? error}</p>}
        </div>
        <div className="sheet-slice-preview checker checker-slate">
          {source ? (
            <div className="export-preview-frame" style={fitPreviewFrame(source.width, source.height)}>
              <Artwork pixels={source.pixels} width={source.width} height={source.height} maxSide={4096} className="export-preview-canvas" />
              <svg className="export-preview-boxes" viewBox={`0 0 ${source.width} ${source.height}`} preserveAspectRatio="none" aria-hidden="true">
                {!!remainder?.right && <rect className="sheet-remainder" x={source.width - remainder.right} y={offsetY}
                  width={remainder.right} height={source.height - offsetY} />}
                {!!remainder?.bottom && <rect className="sheet-remainder" x={offsetX} y={source.height - remainder.bottom}
                  width={source.width - offsetX} height={remainder.bottom} />}
                {rects.map((rect) => (
                  <rect
                    key={rect.index}
                    x={rect.x + 0.25}
                    y={rect.y + 0.25}
                    width={Math.max(0.5, rect.w - 0.5)}
                    height={Math.max(0.5, rect.h - 0.5)}
                    className={rect === selected ? "atlas-box is-selected" : rect.empty ? "atlas-box is-shared" : "atlas-box"}
                  />
                ))}
              </svg>
            </div>
          ) : (
            <button type="button" className="sheet-empty-trigger" onClick={() => fileRef.current?.click()}>
              <Image size={24} aria-hidden="true" />
              <span>PNG / WebP / GIF</span>
            </button>
          )}
        </div>
      </div>
      <FormFooter cancel={cancel} disabled={!source || !rects.length} label={rects.length
        ? label(`导入 ${frameCount}`, `Import ${frameCount}`) : label("导入", "Import")} />
    </form>
  </Dialog>;
}

export function DitherDialog({ cancel, apply, initial }: Buttons & {
  initial?: readonly (readonly boolean[])[]; apply: (matrix: boolean[][]) => void;
}) {
  const makeMatrix = (size: number) => Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => (x + y) % 2 === 0));
  const [matrix, setMatrix] = useState(() => initial?.map((row) => [...row]) ?? makeMatrix(4));
  return <Dialog title={label("自定义抖动矩阵", "Custom dither matrix")} icon={Grid2X2} close={cancel}><form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(matrix); }}>
    <SegmentedControl fullWidth size="md" ariaLabel={label("矩阵尺寸", "Matrix size")}
      value={String(matrix.length)}
      options={[{ value: "4", label: "4 × 4" }, { value: "8", label: "8 × 8" }]}
      onChange={(val) => setMatrix(makeMatrix(Number(val)))} />
    <div className="dither-matrix" style={{ gridTemplateColumns: "repeat(" + matrix.length + ", 1fr)" }}>
      {matrix.flatMap((row, y) => row.map((value, x) => <button key={x + ":" + y} type="button"
        aria-label={label("第 " + (y + 1) + " 行第 " + (x + 1) + " 列", `Row ${y + 1}, column ${x + 1}`)} aria-pressed={value}
        onClick={() => setMatrix(matrix.map((cells, i) => i === y ? cells.map((cell, j) => j === x ? !cell : cell) : cells))} />))}
    </div><FormFooter cancel={cancel} /></form></Dialog>;
}

export function ConfirmDialog({ title, path, conflict, recovery, progress, cancel, answer, canSave }: Buttons & {
  canSave: boolean;
  title: string; path: string | null; conflict?: boolean; recovery?: CloseRecovery;
  progress?: { index: number; total: number }; answer: (choice: Answer) => void;
}) {
  // App keys the prompt by tab, so every subsequent project gets its own guard.
  const [discarding, setDiscarding] = useState(false);
  const focus = useConfirmFocus(discarding);
  const nextGuard = useConfirmationGuard(!!progress && progress.index > 1);
  const discardGuard = useConfirmationGuard(discarding);
  const guard = discarding ? discardGuard : nextGuard;
  const versions = recovery?.versions;
  const owned = versions !== undefined;
  const source = recovery?.sourcePath;
  const close = () => discarding ? setDiscarding(false) : cancel();
  return <Dialog className={owned ? "confirm-recovery" : ""} title={discarding ? label("永久丢弃恢复版本？", "Permanently discard recovery versions?")
    : owned ? label("关闭恢复副本？", "Close recovered copy?")
    : !canSave ? label("放弃未保存的更改？", "Discard unsaved changes?")
    : conflict ? label("保留当前版本？", "Keep this version?") : label("保存更改？", "Save changes?")} close={close}>
    <p className="confirm-message" role="alert">
      {discarding
        ? label(`丢弃“${title}”的当前更改及全部 ${versions} 个恢复版本，无法撤销。磁盘原稿和其他工程不变。`,
          `Discard edits to “${title}” and all ${versions} recovery version${versions === 1 ? "" : "s"}? This cannot be undone. The original file and other projects stay intact.`)
        : owned
        ? label(`“${title}”尚未另存。保留快照或另存副本后，恢复记录仍在主页的“待恢复”中。`,
          `“${title}” is unsaved. Keep a snapshot or save a copy to retain its history in Pending recovery on Home.`)
        : conflict
        ? label(`“${title}”的磁盘文件已变化或无法读取。另存为可保留当前版本。`,
          `“${title}” changed on disk or cannot be read. Use Save As to keep this version.`)
        : label(`“${title}”有未保存的更改。`, `“${title}” has unsaved changes.`)}
      {versions === 0 && label(" 无法核对版本数，暂不能丢弃。", " Discard is disabled until the version count is verified.")}
      {source && <small className="confirm-path" title={source}>{label("来源 · ", "Source · ")}{source}</small>}
      {path && <small className="confirm-path" title={path}>{path}</small>}
    </p>
    <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
      {progress && progress.total > 1 && <span className="confirm-progress" role="status">
        {label("工程", "Project")} {progress.index} / {progress.total}
      </span>}
      <button type="button" ref={focus.cancel} data-initial-focus={!owned || guard.guarded ? true : undefined} className="secondary" onClick={close}
        onKeyDown={guard.onCancelKeyDown}>{label("取消", "Cancel")}</button>
      {discarding ? <button type="button" disabled={guard.guarded} className="danger" onClick={() => answer("discard")}>
        {label("确认永久丢弃", "Discard permanently")}</button> : <>
        <button type="button" ref={focus.trigger} disabled={guard.guarded || versions === 0} className="danger"
          onClick={() => owned ? setDiscarding(true) : answer("discard")}>
          {owned ? (versions ? label(`丢弃全部 ${versions} 个恢复版本…`, `Discard all ${versions} recovery version${versions === 1 ? "" : "s"}…`)
            : label("丢弃全部恢复版本…", "Discard all recovery versions…"))
            : conflict ? label("放弃当前版本", "Discard this version") : label("放弃更改", "Discard changes")}</button>
        {canSave && <button type="button" disabled={guard.guarded} className={owned ? "secondary" : "primary"} onClick={() => answer("save")}>
          {recovery ? label("另存副本…", "Save a copy…") : conflict ? label("另存为…", "Save As…") : label("保存", "Save")}</button>}
        {owned && <button type="button" data-initial-focus disabled={guard.guarded} className="primary" onClick={() => answer("keep")}>
          {label("关闭并保留快照", "Close and keep snapshot")}</button>}
      </>}
    </div>
  </Dialog>;
}

export function AlignFramesDialog({ doc, selected, initialMode, apply, cancel }: Buttons & {
  doc: PixelDocument;
  selected: readonly string[];
  initialMode?: "bottom" | "pivotCenter";
  apply: (plan: PositionPlan) => void;
}) {
  const [scope, setScope] = useState(initialMode || selected.length > 1 ? "selection" : "all");
  const [mode, setMode] = useState<GroundAlignMode>(initialMode ?? "bottom");
  const [includeHidden, setIncludeHidden] = useState(false);
  const picked = useMemo(() => {
    const ids = new Set(selected);
    return doc.frames.flatMap((f, i) => ids.has(f.id) ? [i] : []);
  }, [doc.frames, selected]);
  const minimum = initialMode && selected.length === 1 ? 1 : 2;
  const selectionValid = picked.length >= minimum && picked.length === selected.length;
  const valid = scope === "selection" ? selectionValid : doc.frames.length >= 2;
  const indices = useMemo(() => scope === "selection" ? picked : doc.frames.map((_, i) => i), [scope, picked, doc.frames]);
  const overrides = indices.some(i => doc.metadata.framePivots?.[i]);
  const alignmentMode = !overrides && mode === "framePivotCenter" ? "pivotCenter" : mode;
  const plan = useMemo(() => planFrameAlignment(doc, valid ? indices : [], alignmentMode, includeHidden),
    [doc, valid, indices, alignmentMode, includeHidden]);
  const { notice, ready } = usePositionReview(plan);
  const range = label("帧范围", "Frame range");
  const alignment = label("对齐方式", "Alignment");
  const single = indices.length === 1;
  const canApply = valid && ready && (!single || alignmentMode !== "bottom");
  return <Dialog title={label("对齐帧", "Align frames")} close={cancel}>
    <form className="dialog-form" onSubmit={e => {
      e.preventDefault();
      if (canApply) apply(plan);
    }}>
      <label>{range}<VisualSelect ariaLabel={range} value={scope} onChange={setScope} options={[
        { value: "all", label: `${label("全部帧", "All frames")} · ${doc.frames.length}` },
        { value: "selection", label: `${label("时间轴所选帧", "Timeline selection")} · ${picked.length}`, disabled: !selectionValid },
      ]} /></label>
      {!valid && <p role="alert">{label("帧范围已变化，请重新选择。", "The frame range changed. Select frames again.")}</p>}
      <label>{alignment}<VisualSelect<GroundAlignMode> ariaLabel={alignment} value={alignmentMode} onChange={setMode} options={[
        { value: "bottom", label: label("对齐最低轮廓底边", "Align to lowest silhouette edge"), disabled: single },
        { value: "pivotCenter", label: label("底边中心对齐文档锚点", "Center bottom edge on document pivot") },
        ...(overrides ? [{ value: "framePivotCenter" as const, label: label("底边中心对齐各帧锚点", "Center bottom edge on each frame’s pivot") }] : []),
      ]} /></label>
      {plan.hidden.length > 0 && <label className="check-field" title={plan.hidden.join(", ")}>
        <input type="checkbox" checked={includeHidden} onChange={e => setIncludeHidden(e.currentTarget.checked)} />
        {label(`包括隐藏层（${plan.hidden.length}）`, `Include hidden layers (${plan.hidden.length})`)}
      </label>}
      {plan.protectedLayers.length > 0 && <p className="position-scope" title={plan.protectedLayers.join(", ")}>
        {label(`跳过 ${plan.protectedLayers.length} 个锁定或透明度锁定图层`,
          `Skipping ${plan.protectedLayers.length} locked or alpha-locked layer${plan.protectedLayers.length === 1 ? "" : "s"}`)} · {plan.protectedLayers.slice(0, 3).join(", ")}
        {plan.protectedLayers.length > 3 && "…"}
      </p>}
      {valid && !plan.overBudget && <p className="position-scope" role="status"
        title={doc.layers.filter(layer => plan.movedLayers.has(layer.id)).map(layer => layer.name).join(", ")}>
        {plan.moves.length ? label(`移动 ${plan.moves.length} 个单元格（${plan.movedLayers.size} 个图层）`,
          `Move ${plan.moves.length} cel${plan.moves.length === 1 ? "" : "s"} in ${plan.movedLayers.size} layer${plan.movedLayers.size === 1 ? "" : "s"}`) : label("没有需要移动的单元格。", "No cels need to move.")}
      </p>}
      {notice}
      <FormFooter cancel={cancel} label={label("对齐", "Align")} disabled={!canApply} />
    </form>
  </Dialog>;
}

type PickerValue = { hue: number; saturation: number; brightness: number; alpha: number };

function pickerFromHex(color: string, fallbackHue = 0): PickerValue {
  const [red, green, blue, alpha] = unpackRgba(parseColor(color));
  const high = Math.max(red, green, blue), low = Math.min(red, green, blue);
  const spread = high - low;
  let hue = fallbackHue;
  if (spread > 0) {
    const sector = high === red ? (green - blue) / spread : high === green
      ? (blue - red) / spread + 2 : (red - green) / spread + 4;
    hue = (sector * 60 + 360) % 360;
  }
  return { hue, saturation: high === 0 ? 0 : spread / high, brightness: high / 255, alpha };
}

function hexFromPicker({ hue, saturation, brightness, alpha }: PickerValue) {
  const chroma = brightness * saturation;
  const sector = hue / 60;
  const second = chroma * (1 - Math.abs(sector % 2 - 1));
  const [red, green, blue] = [
    [chroma, second, 0], [second, chroma, 0], [0, chroma, second],
    [0, second, chroma], [second, 0, chroma], [chroma, 0, second],
  ][Math.floor(sector) % 6];
  const offset = brightness - chroma;
  const byte = (channel: number) => Math.round((channel + offset) * 255);
  return formatColor(packRgba(byte(red), byte(green), byte(blue), alpha));
}

export function ColorDialog({
  value, title, submitLabel, cancel, apply,
  preview, index, initialRemap = false,
}: Buttons & {
  value: string;
  title: string;
  submitLabel: string;
  preview?: PreviewSource;
  index?: number;
  initialRemap?: boolean;
  apply: (color: string, remapOptions?: { remap: boolean; scope: "project" | "frame" }) => void;
}) {
  const original = tryNormalizeColor(value);
  const [picker, setPicker] = useState(() => pickerFromHex(original ?? "#000000"));
  const [input, setInput] = useState(original ?? value);
  const [remap, setRemap] = useState(initialRemap);
  const [remapScope, setRemapScope] = useState<"project" | "frame">("project");
  const allowRemap = preview !== undefined && index !== undefined && !!original
    && Number.isInteger(index) && index >= 0 && index < preview.doc.palette.length;
  const canonical = tryNormalizeColor(input);
  const currentColor = canonical ?? hexFromPicker(picker);

  const stats = useMemo(() => !allowRemap || !remap ? null : recolorStats(preview.doc, index, remapScope === "project"
    ? { kind: "project" } : { kind: "frame", frameIndex: preview.doc.activeFrame }), [preview, index, remap, remapScope, allowRemap]);
  const edit = useMemo<PreviewEdit | null>(() => remap && allowRemap && canonical && canonical !== original
    ? { type: "color", index, color: canonical } : null, [remap, allowRemap, index, canonical, original]);

  function updateColor(change: Partial<PickerValue>) {
    const next = { ...picker, ...change };
    setPicker(next);
    setInput(hexFromPicker(next));
  }

  function pickPosition(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    updateColor({
      saturation: clamp((event.clientX - rect.x) / rect.width, 0, 1),
      brightness: clamp(1 - (event.clientY - rect.y) / rect.height, 0, 1),
    });
  }

  return <Dialog title={title} close={cancel} className="creation-dialog">
    {preview && remap && <CreationPreview source={preview} edit={edit} />}
    <form className="dialog-form" onSubmit={(e) => {
    e.preventDefault();
    if (canonical) apply(canonical, allowRemap ? { remap, scope: remapScope } : undefined);
  }}>
    <div className="color-plane" role="group" aria-label={label("饱和度与明度", "Saturation and value")} tabIndex={0}
      style={{ backgroundColor: `hsl(${picker.hue} 100% 50%)` }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        pickPosition(event);
      }}
      onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) pickPosition(event); }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 0.05 : 0.01;
        const offsets: Partial<Record<string, [number, number]>> = {
          ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowDown: [0, -step], ArrowUp: [0, step],
        };
        const offset = offsets[event.key];
        if (!offset) return;
        event.preventDefault();
        updateColor({ saturation: clamp(picker.saturation + offset[0], 0, 1), brightness: clamp(picker.brightness + offset[1], 0, 1) });
      }}>
      <span className="color-plane-target" style={{ left: `${picker.saturation * 100}%`, top: `${(1 - picker.brightness) * 100}%` }} />
    </div>
    <label className="color-slider"><span>{label("色相 ", "Hue ")}<output>{Math.round(picker.hue)}°</output></span>
      <input type="range" className="hue-slider" aria-label={label("色相", "Hue")} min={0} max={360} step={0.1} value={picker.hue}
        onChange={(event) => updateColor({ hue: +event.currentTarget.value })} /></label>
    <div className="picker-color-row">
      <div className="picker-swatch checker checker-slate" aria-hidden><span style={{ background: currentColor }} /></div>
      <label>{label("十六进制色值", "Hex color")}<input data-initial-focus className="mono" maxLength={9} spellCheck={false} placeholder="#RRGGBB" value={input}
        aria-invalid={canonical === null} onChange={(event) => {
          const next = event.currentTarget.value;
          setInput(next);
          const color = tryNormalizeColor(next);
          if (color) setPicker(pickerFromHex(color, picker.hue));
        }} /></label>
    </div>
    <label className="color-slider"><span>{label("不透明度 ", "Opacity ")}<output>{Math.round(picker.alpha * 100 / 255)}%</output></span>
      <input type="range" aria-label={label("不透明度", "Opacity")} min={0} max={255} value={picker.alpha}
        onChange={(event) => updateColor({ alpha: +event.currentTarget.value })} /></label>
    {allowRemap && (
      <div className="color-remap-box">
        <ToggleSwitch
          checked={remap}
          label={label("同步替换同色像素", "Replace matching pixels")}
          onChange={setRemap}
        />
        {stats && (
          <>
            <SegmentedControl
              fullWidth
              size="sm"
              ariaLabel={label("替换范围", "Remap scope")}
              value={remapScope}
              options={[
                { value: "project", label: label("全部帧", "All frames") },
                { value: "frame", label: label("当前帧", "Current frame") },
              ]}
              onChange={setRemapScope}
            />
            <div className="color-remap-meta">
              <span className="color-remap-pair">
                <i className="color-remap-dot" style={{ background: original ?? undefined }} />
                <span>→</span>
                <i className="color-remap-dot" style={{ background: currentColor }} />
              </span>
              <span className="mono">
                {label(`可改 ${stats.count} 像素`, `${stats.count} editable pixels`)}
              </span>
            </div>
            {remapScope === "frame" && <small>{label("色板全工程共用。", "The palette is shared across frames.")}</small>}
            {(stats.skipped > 0 || stats.preserved > 0) && <small role="status">
              {stats.skipped > 0 && label(`受保护，跳过 ${stats.skipped} 像素。`, `Skipped ${stats.skipped} protected pixels. `)}
              {stats.preserved > 0 && label(`${stats.preserved} 像素保留透明度。`, `Alpha preserved on ${stats.preserved} pixels.`)}
            </small>}
            {stats.linkedFrames.length > 0 && <small className="linked-frames" role="status">
              {label(`将同步改动关联帧 ${stats.linkedFrames.join("、")}。`, `Also updates linked frames ${stats.linkedFrames.join(", ")}.`)}
            </small>}
          </>
        )}
      </div>
    )}
    <div className="dialog-footer"><button type="button" className="secondary" onClick={cancel}>{label("取消", "Cancel")}</button>
      <button type="submit" className="primary" disabled={!canonical}>{submitLabel}</button></div>
  </form></Dialog>;
}

const liveFxKinds = ["outline", "dropShadow", "colorOverlay"] as const;
function liveFxName(kind: LiveLayerFx["kind"]) {
  switch (kind) {
    case "outline": return label("描边", "Outline");
    case "dropShadow": return label("投影", "Drop shadow");
    case "colorOverlay": return label("颜色叠加", "Color overlay");
  }
}

function newLiveFx(kind: LiveLayerFx["kind"], id = crypto.randomUUID()): LiveLayerFx {
  const base = { id, enabled: true, color: "#141020" };
  if (kind === "outline") return { ...base, kind, mode: "solid", connectivity: 4, inner: false, thickness: 1 };
  if (kind === "dropShadow") return { ...base, kind, offsetX: 1, offsetY: 1, opacity: 50 };
  return { ...base, kind, opacity: 45 };
}

function LiveFxColor({ value, change }: { value: string; change: (color: string) => void }) {
  const [draft, setDraft] = useState(value);
  return <ColorChipInput label={label("特效颜色", "Effect color")} value={draft} onChange={next => {
    setDraft(next);
    // Keep partial input out of the preview, including when switching to Sel-out hides the field.
    const color = tryNormalizeColor(next);
    if (color) change(color);
  }} />;
}

export function LiveFxDialog({ layerId, preview, cancel, apply }: Buttons & {
  layerId: string; preview: PreviewSource; apply: (effects: LiveLayerFx[]) => void;
}) {
  const [list, setList] = useState(() => preview.doc.layers.find(layer => layer.id === layerId)?.liveFx ?? []);
  const edit = useMemo<PreviewEdit>(() => ({ type: "effects", layerId, effects: list }), [layerId, list]);
  function change(index: number, effect: LiveLayerFx) {
    setList((current) => current.map((old, i) => index === i ? effect : old));
  }
  function move(index: number, step: number) {
    setList((current) => {
      const next = [...current];
      [next[index], next[index + step]] = [next[index + step], next[index]];
      return next;
    });
  }
  return <Dialog title={label("实时图层特效", "Live layer effects")} icon={Sparkles} close={cancel} className="creation-dialog">
    <CreationPreview source={preview} edit={edit} />
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(list); }}>
      <div className="dialog-scroll fx-list">
        {!list.length && <p role="status">{label("暂无特效", "No effects yet")}</p>}
        {list.map((effect, index) => <fieldset key={effect.id}>
          <legend>{liveFxName(effect.kind)}</legend>
          <div className="inline-field">
            <Check label={label("启用", "Enabled")} checked={effect.enabled}
              change={(enabled) => change(index, { ...effect, enabled })} />
            <span className="spacer" />
            <button className="secondary" type="button" disabled={!index} onClick={() => move(index, -1)} aria-label={label("上移", "Move up")}>↑</button>
            <button className="secondary" type="button" disabled={index === list.length - 1} onClick={() => move(index, 1)} aria-label={label("下移", "Move down")}>↓</button>
            <button className="secondary" type="button" onClick={() => setList((current) => current.filter(({ id }) => id !== effect.id))}>
              {label("移除", "Remove")}
            </button>
          </div>
          {(effect.kind !== "outline" || effect.mode !== "selOut") &&
            <div className={effect.kind === "outline" ? undefined : "two-fields effect-color-row"}>
              <LiveFxColor value={effect.color} change={color => change(index, { ...effect, color })} />
              {effect.kind !== "outline" && <FillSlider label={label("不透明度", "Opacity")} value={effect.opacity} min={0} max={100}
                displayValue={`${effect.opacity}%`} onChange={(opacity) => change(index, { ...effect, opacity })} />}
            </div>}
          {effect.kind === "outline" ? <div className="fx-fields">
            <SegmentedControl size="sm" ariaLabel={label("着色", "Coloring")} value={effect.mode}
              options={[{ value: "solid", label: label("单色", "Solid") }, { value: "selOut", label: label("自适应", "Sel-out") }]}
              onChange={(mode) => change(index, { ...effect, mode: mode as typeof effect.mode })} />
            <SegmentedControl size="sm" ariaLabel={label("邻域", "Connectivity")} value={String(effect.connectivity)}
              options={[
                { value: "4", label: "4", icon: <NeighborGlyph count={4} /> },
                { value: "8", label: "8", icon: <NeighborGlyph count={8} /> },
              ]}
              onChange={(value) => change(index, { ...effect, connectivity: Number(value) as 4 | 8 })} />
            <SegmentedControl size="sm" ariaLabel={label("厚度", "Thickness")} value={String(effect.thickness)}
              options={[{ value: "1", label: "1 px" }, { value: "2", label: "2 px" }]}
              onChange={(value) => change(index, { ...effect, thickness: Number(value) as 1 | 2 })} />
            <Check label={label("内描边", "Inner outline")} checked={effect.inner} change={(inner) => change(index, { ...effect, inner })} />
          </div> : effect.kind === "dropShadow" && <div className="two-fields">
            <NumberField label={label("X 偏移", "Offset X")} unit="px" value={effect.offsetX} min={-16} max={16} change={(offsetX) => change(index, { ...effect, offsetX })} />
            <NumberField label={label("Y 偏移", "Offset Y")} unit="px" value={effect.offsetY} min={-16} max={16} change={(offsetY) => change(index, { ...effect, offsetY })} />
          </div>}
        </fieldset>)}
      </div>
      <div className="inline-field">{liveFxKinds.map((kind) =>
        <button className="secondary" type="button" key={kind} onClick={() => setList((current) => [...current, newLiveFx(kind)])}>+ {liveFxName(kind)}</button>)}</div>
      <FormFooter cancel={cancel} />
    </form>
  </Dialog>;
}

type BatchOperation = BatchCelOperation | { kind: "filter"; filter: "stray" | "outline" | "replace"; values?: OperationValues };

export function BatchDialog({ preview, fg, bg, cancel, apply, hasSelection }: Buttons & {
  preview: PreviewSource; fg: string; bg: string; hasSelection?: boolean; apply: (scope: BatchCelScope, op: BatchOperation) => void;
}) {
  const { doc } = preview;
  const [scope, setScope] = useState("activeLayer");
  const [mode, setMode] = useState("translate");
  const [from, setFrom] = useState(doc.activeFrame + 1);
  const [to, setTo] = useState(doc.frames.length);
  const [x, setX] = useState(1), [y, setY] = useState(0);
  const [wrap, setWrap] = useState(false);
  const op = useMemo<BatchOperation>(() => {
    if (mode === "translate") return { kind: "translate", dx: x, dy: y, wrapX: wrap, wrapY: wrap };
    if (mode === "rotate") return { kind: "rotate", turns: 1 };
    if (mode === "flipX" || mode === "flipY") return { kind: "flip", axis: mode === "flipX" ? "horizontal" : "vertical" };
    if (mode === "clean") return { kind: "filter", filter: "stray" };
    if (mode === "replace") return { kind: "filter", filter: "replace", values: filterDefaults("replace", fg, bg) };
    return { kind: "filter", filter: "outline", values: filterDefaults("outline", fg, fg) };
  }, [mode, x, y, wrap, fg, bg]);
  const selection = useMemo<BatchCelScope>(() => scope === "range" ? { kind: "selection",
    frameIds: doc.frames.slice(from - 1, to).map(({ id }) => id), layerIds: [doc.layers[doc.activeLayer].id] }
    : { kind: scope === "visibleLayers" ? "visibleLayers" : "activeLayer" }, [doc, scope, from, to]);
  const access = op.kind === "filter" ? filterAccess(op.filter, op.values?.mode) : "shape";
  const targets = useMemo(() => rasterTargets(doc, selection, access, op.kind === "filter" ? "filter" : undefined),
    [doc, selection, access, op.kind]);
  const invalidRange = scope === "range" && from > to;
  const blocked = invalidRange || !targets.ids.length;
  const edit = useMemo<PreviewEdit | null>(() => blocked ? null : op.kind === "filter"
    ? { type: "filter", kind: op.filter, values: op.values, mask: null, targets }
    : { type: "transform", operation: op, targets }, [blocked, op, targets]);
  const frame = scope === "range" && !invalidRange && (doc.activeFrame < from - 1 || doc.activeFrame >= to)
    ? from - 1 : doc.activeFrame;
  return <Dialog title={label("跨帧批量变换", "Batch cel transform")} close={cancel} className="creation-dialog">
    <CreationPreview source={preview} edit={edit} frame={frame} />
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (!blocked) apply(selection, op);
    }}>
      <div style={{ display: "grid", gap: 5 }}>
        <SegmentedControl fullWidth size="sm" ariaLabel={label("范围", "Scope")}
          value={scope} onChange={setScope} options={[
            { value: "activeLayer", label: label("当前层全帧", "Layer · all frames"), title: label("当前图层所有帧", "All frames of active layer") },
            { value: "range", label: label("当前层帧段", "Layer · range"), title: label("当前图层指定帧段", "Frame range of active layer") },
            { value: "visibleLayers", label: label("全部可见层", "Visible layers"), title: label("全部可见图层", "All visible layers") },
          ]} />
        {scope === "range" && <div className="two-fields">
          <ScrubNumber label={label("起始帧", "From frame")} min={1} max={doc.frames.length} value={from} onChange={setFrom} />
          <ScrubNumber label={label("结束帧", "To frame")} min={1} max={doc.frames.length} value={to} onChange={setTo} />
        </div>}
        {invalidRange ? <p className="field-error" role="status">{label("起始帧不能晚于结束帧。", "Start frame cannot be after end frame.")}</p>
          : <RasterScopeNotice targets={targets} ignoresSelection={hasSelection} />}
      </div>
      <Options label={label("操作", "Operation")} value={mode} change={setMode} options={[
        ["translate", label("平移", "Translate")], ["flipX", label("水平翻转", "Flip horizontally")],
        ["flipY", label("垂直翻转", "Flip vertically")], ["rotate", label("顺时针旋转 90°", "Rotate 90° clockwise")],
        ["outline", label("以前景色描边", "Outline in foreground color")], ["replace", label("前景色替换为背景色", "Replace foreground with background")],
        ["clean", label("清理八邻孤点", "Remove 8-way isolated pixels")],
      ]} />
      {mode === "translate" && <><div className="two-fields">
        <ScrubNumber label={label("位移 X", "Offset X")} unit="px" min={-MAX_SIDE} max={MAX_SIDE} value={x} onChange={setX} />
        <ScrubNumber label={label("位移 Y", "Offset Y")} unit="px" min={-MAX_SIDE} max={MAX_SIDE} value={y} onChange={setY} />
      </div><Check label={label("循环偏移", "Wrap offset")} checked={wrap} change={setWrap} /></>}
      <FormFooter cancel={cancel} disabled={blocked} />
    </form>
  </Dialog>;
}

export type SelectionOperation = "expand" | "contract" | "border" | "stroke";
export function SelectionDialog({ kind, cancel, apply }: Buttons & {
  kind: SelectionOperation; apply: (size: number, placement: SelectionStrokePlacement) => void;
}) {
  const [size, setSize] = useState(1);
  const [placement, setPlacement] = useState<SelectionStrokePlacement>("inside");
  const titles = { expand: label("扩展选区", "Expand selection"), contract: label("收缩选区", "Contract selection"),
    border: label("边界选区", "Selection border"), stroke: label("选区描边", "Stroke selection") };
  return <Dialog title={titles[kind]} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); apply(size, placement); }}>
      <NumberField label={kind === "border" || kind === "stroke" ? label("宽度", "Width") : label("距离", "Distance")}
        unit="px" min={1} max={kind === "border" ? 8 : 16} value={size} change={setSize} />
      {kind === "stroke" && <Options label={label("描边位置", "Stroke placement")} value={placement} options={[
        ["inside", label("内侧", "Inside")], ["center", label("居中", "Centered")], ["outside", label("外侧", "Outside")],
      ]} change={(value) => setPlacement(value as SelectionStrokePlacement)} />}
      <FormFooter cancel={cancel} />
    </form>
  </Dialog>;
}

// Keep the decoded source and a worker copy within 128 MiB of RGBA data, independent of output dimensions.
const MAX_SAMPLE_PIXELS = 4096 * 4096;

function pixelateError(cause: unknown, phase: "decode" | "preview") {
  const error = toAppError(cause, "INTERNAL");
  if (phase === "decode" && error.code === "LIMIT_EXCEEDED" && error.params?.limit === MAX_SAMPLE_PIXELS) {
    const { width, height } = error.params;
    return label(
      `原图 ${width}×${height} px 超过 ${MAX_SAMPLE_PIXELS.toLocaleString()} 像素，请缩小后重试。`,
      `Source ${width}×${height} px exceeds ${MAX_SAMPLE_PIXELS.toLocaleString()} pixels. Reduce the image size and retry.`);
  }
  if (error.code === "LIMIT_EXCEEDED" || error.code === "INVALID_INPUT") return toUserMessage(error);
  recordDiagnostic(phase === "decode" ? "pixelate.decode" : "pixelate.preview", cause);
  if (error.code === "TIMEOUT" || (cause instanceof DOMException && cause.name === "TimeoutError")) {
    return label("像素化超时，请缩小原图或目标尺寸后重试。", "Pixelation timed out. Try a smaller source or output size.");
  }
  return phase === "decode"
    ? label("无法读取原图，请检查文件和图片格式。", "Could not read the source. Check the file and image format.")
    : label("像素化失败，请缩小原图或目标尺寸后重试。", "Pixelation failed. Try a smaller source or output size.");
}

export function PixelateDialog({ palette, cancel, apply }: Buttons & {
  palette: readonly string[];
  apply: (pixels: Pixels, width: number, height: number, name: string, colors: readonly string[]) => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef(0);
  const [source, setSource] = useState<{ name: string; pixels: Pixels; width: number; height: number }>();
  const [w, setW] = useState(32), [h, setH] = useState(32);
  const [sampling, setSampling] = useState<"center" | "dominant">("dominant");
  const [usePalette, setUsePalette] = useState(false);
  const [colors, setColors] = useState(16);
  const [strength, setStrength] = useState(25);
  const sizeIssue = canvasSizeError(w, h);
  const job = useMemo(() => !source || sizeIssue ? null : ({
    kind: "pixelate" as const, width: source.width, height: source.height, w, h,
    options: { sampling, palette: usePalette ? palette : undefined, colorCount: colors, ditherStrength: strength / 100 },
  }), [source, sizeIssue, w, h, sampling, usePalette, palette, colors, strength]);
  const [result, setResult] = useState<{ pixels: Pixels; job: NonNullable<typeof job> }>();
  const preview = result?.job === job ? result : undefined;
  const [error, setError] = useState("");
  useEffect(() => () => { sourceRef.current++; }, []);
  useEffect(() => {
    if (!source || !job) return;
    setError("");
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void tryRunRasterJob(job, [source.pixels], controller.signal).then(output => {
        if (controller.signal.aborted) return;
        if (!output.ok) {
          if (output.error.kind !== "cancelled") setError(pixelateError(output.error, "preview"));
          return;
        }
        setResult({ pixels: output.value[0], job });
      }).catch(error => {
        if (!controller.signal.aborted) setError(pixelateError(error, "preview"));
      });
    }, 50);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [source, job]);
  return <Dialog className="pixelate-dialog" title={label("概念图智能像素化", "Pixelate concept image")} icon={Wand2} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (!source || !preview) return;
      let swatches = palette;
      if (!usePalette || !palette.length) {
        const extracted = tryExtractPaletteFromPixels([preview.pixels], colors);
        if (!extracted.ok) { setError(toUserMessage(extracted.error)); return; }
        swatches = extracted.value;
      }
      apply(preview.pixels, w, h, source.name, swatches);
    }}>
      <input ref={fileRef} hidden type="file" accept="image/png,image/jpeg,image/webp,image/bmp"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (!file) return;
          event.currentTarget.value = "";
          const request = ++sourceRef.current;
          setSource(undefined); setResult(undefined); setError("");
          void tryReadSheetImage(file, MAX_SAMPLE_PIXELS).then(image => {
            if (request !== sourceRef.current) return;
            if (!image.ok) { setError(pixelateError(image.error, "decode")); return; }
            const { pixels, width, height } = image.value;
            setSource({ name: file.name.replace(/\.[^.]+$/, ""), pixels, width, height });
            const ratio = Math.min(1, 64 / Math.max(width, height));
            setW(Math.max(1, Math.round(width * ratio))); setH(Math.max(1, Math.round(height * ratio)));
          }).catch(error => {
            if (request === sourceRef.current) setError(pixelateError(error, "decode"));
          });
        }} />
      <button type="button" className="secondary sheet-pick-btn" title={source?.name} onClick={() => fileRef.current?.click()}>
        <FolderOpen size={14} aria-hidden="true" />
        <span>{source?.name ?? label("选择原图…", "Choose source image…")}</span>
        {source && <small>{source.width}×{source.height} px</small>}
      </button>
      <div className="pixelate-size">
        <span className="pp-section-caption">{label("目标尺寸", "Output dimensions")}</span>
        <DimensionPair key={source?.name} w={w} h={h} names={[label("目标宽度", "Target width"), label("目标高度", "Target height")]}
          change={(width, height) => { setW(width); setH(height); }} />
      </div>
      <Options label={label("采样方式", "Sampling")} value={sampling} options={[
        ["dominant", label("区域主色", "Dominant color")], ["center", label("中心像素", "Center pixel")],
      ]} change={(value) => setSampling(value as typeof sampling)} />
      <FillSlider label={label("抖动强度", "Dither strength")} min={0} max={100} value={strength} displayValue={`${strength}%`} onChange={setStrength} />
      <div className="two-fields" style={{ alignItems: "center" }}>
        <Check label={label("使用工程调色板", "Use project palette")} checked={usePalette} change={setUsePalette} />
        {!usePalette && <NumberField label={label("自动色数", "Auto colors")} min={8} max={64} value={colors} change={setColors} />}
      </div>
      {job && <div className="dialog-art checker checker-slate" aria-busy={!preview && !error}>
        {preview && <Artwork width={w} height={h} pixels={preview.pixels} label={label("像素化预览", "Pixelation preview")} maxSide={150} />}
      </div>}
      {(sizeIssue || error) && <output role="alert" className="field-error">{sizeIssue || error}</output>}
      <FormFooter cancel={cancel} label={label("导入像素稿", "Import pixel draft")} disabled={!source || !preview} />
    </form>
  </Dialog>;
}

type TextRaster = PixelTextRaster;
type TextFont = NonNullable<PixelTextOptions["font"]> | "system";
export type PixelTextDraft = {
  text: string; font: TextFont; size: number; spacing: number;
  align: NonNullable<PixelTextOptions["align"]>; outline: boolean; shadow: boolean;
};

function systemPixelText(text: string, options: PixelTextOptions): Result<TextRaster> {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new AppError("INTERNAL", label("无法初始化字体画布。", "Could not initialize the font canvas."));
  const lines = text.split("\n");
  const font = '12px "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
  const spacing = options.letterSpacing ?? 1;
  context.font = font;
  const widths = lines.map((line) => Array.from(line).reduce((sum, glyph) => sum + Math.ceil(context.measureText(glyph).width) + spacing, 0));
  const bodyW = Math.max(1, ...widths), bodyH = Math.max(1, 15 * lines.length);
  const scale = options.scale ?? 1, pad = options.outline?.[3] ? 1 : 0, drop = options.shadow?.[3] ? 1 : 0;
  const w = bodyW * scale + 2 * pad + drop, h = bodyH * scale + 2 * pad + drop;
  const size = validatePixelTextSize(w, h);
  if (!size.ok) return size;
  canvas.width = bodyW;
  canvas.height = bodyH;
  context.font = font;
  context.fillStyle = "#FFFFFF";
  context.textBaseline = "top";
  lines.forEach((line, row) => {
    const gap = canvas.width - widths[row];
    let x = options.align === "right" ? gap : options.align === "center" ? Math.floor(gap / 2) : 0;
    for (const glyph of line) { context.fillText(glyph, x, row * 15); x += Math.ceil(context.measureText(glyph).width) + spacing; }
  });
  const alpha = context.getImageData(0, 0, canvas.width, canvas.height).data;
  const fill = new Uint8Array(w * h);
  for (let y = 0; y < bodyH * scale; y++) for (let x = 0; x < bodyW * scale; x++) {
    if (alpha[(Math.floor(y / scale) * bodyW + Math.floor(x / scale)) * 4 + 3] >= 128) {
      fill[(y + pad) * w + x + pad] = 1;
    }
  }
  return { ok: true, value: renderPixelTextMask(fill, w, h, options) };
}

export function PixelTextDialog({ fg, bg, cancel, apply, initial, placeNow }: Buttons & {
  fg: string; bg: string; initial?: PixelTextDraft; placeNow: boolean; apply: (raster: TextRaster, draft: PixelTextDraft) => void;
}) {
  const [text, setText] = useState(initial?.text ?? "");
  const [font, setFont] = useState<TextFont>(initial?.font ?? "mini5x7");
  const [size, setSize] = useState(initial?.size ?? 1), [spacing, setSpacing] = useState(initial?.spacing ?? 1);
  const [align, setAlign] = useState<PixelTextDraft["align"]>(initial?.align ?? "left");
  const [outline, setOutline] = useState(initial?.outline ?? false), [shadow, setShadow] = useState(initial?.shadow ?? false);
  const preview = useMemo(() => {
    if (!text.trim()) return {};
    if (font !== "system") {
      const glyphs = pixelFonts[font].glyphs;
      const missing = [...new Set(Array.from(text).filter(ch => !/[\r\n\t]/.test(ch) && !Object.hasOwn(glyphs, ch)))];
      if (missing.length) return { missing: missing.slice(0, 8).join("") + (missing.length > 8 ? "…" : "") };
    }
    const ink = tryParseColor(fg), border = tryParseColor(bg);
    if (ink === undefined || border === undefined) {
      return { error: label("请重新选择前景色和背景色。", "Choose the foreground and background colors again.") };
    }
    const color = unpackRgba(ink), edge = unpackRgba(border);
    const options: PixelTextOptions = { scale: size, letterSpacing: spacing, align, color,
      outline: outline ? edge : undefined, shadow: shadow ? [0, 0, 0, 255] : undefined };
    try {
      const result = font === "system" ? systemPixelText(text, options) : rasterizePixelTextResult(text, { ...options, font });
      return result.ok ? { raster: result.value } : { error: toUserMessage(result.error) };
    } catch (cause) {
      const error = toAppError(cause, "INTERNAL");
      if (error.code === "LIMIT_EXCEEDED" || error.code === "INVALID_INPUT") return { error: toUserMessage(error) };
      return { error: label("无法预览文字，请尝试其他字体或缩小文字。", "Cannot preview the text. Try another font or a smaller size."), diagnostic: { cause } };
    }
  }, [text, font, size, spacing, align, fg, bg, outline, shadow]);
  useEffect(() => {
    if (preview.diagnostic) recordDiagnostic("pixelText.preview", preview.diagnostic.cause);
  }, [preview.diagnostic]);
  return <Dialog title={label("像素文字", "Pixel text")} icon={Type} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (preview.raster) apply(preview.raster, { text, font, size, spacing, align, outline, shadow });
    }}>
      <label>{label("文字", "Text")}<textarea data-initial-focus rows={3} maxLength={256} value={text} onChange={(event) => setText(event.currentTarget.value)} /></label>
      <Options label={label("字体", "Font")} value={font} options={[
        ["mini5x7", "Mini 5×7"], ["arcade8x8", "Arcade 8×8"], ["system", label("系统点阵", "System CJK")],
      ]} change={(value) => setFont(value as TextFont)} />
      {preview.missing && <div className="stamp-notice" role="alert">
        {label(`缺少字符「${preview.missing}」`, `Missing characters “${preview.missing}”`)}
        <button type="button" className="secondary" onClick={() => setFont("system")}>{label("改用系统点阵", "Use System CJK")}</button>
      </div>}
      <div className="two-fields">
        <label>{label("对齐", "Alignment")}<SegmentedControl fullWidth size="md" ariaLabel={label("对齐", "Alignment")} value={align}
          options={[
            { value: "left", icon: <AlignLeft size={14} />, title: label("居左", "Left") },
            { value: "center", icon: <AlignCenter size={14} />, title: label("居中", "Center") },
            { value: "right", icon: <AlignRight size={14} />, title: label("居右", "Right") },
          ]}
          onChange={(value) => setAlign(value as typeof align)} /></label>
        <div className="two-fields">
          <NumberField label={label("放大", "Scale")} unit="×" min={1} max={4} value={size} change={setSize} />
          <NumberField label={label("字距", "Spacing")} unit="px" min={0} max={16} value={spacing} change={setSpacing} />
        </div>
      </div>
      <div className="check-row">
        <Check label={label("背景色描边", "Outline in background color")} checked={outline} change={setOutline} />
        <Check label={label("投影", "Shadow")} checked={shadow} change={setShadow} />
      </div>
      {preview.raster && <div className="dialog-art checker checker-slate"><Artwork width={preview.raster.w} height={preview.raster.h}
        pixels={preview.raster.pixels} maxSide={256} /></div>}
      {preview.error && <output role="alert" className="field-error">{preview.error}</output>}
      <FormFooter cancel={cancel} disabled={!preview.raster} label={placeNow ? label("放在此处", "Place here") : label("准备放置", "Prepare to place")} />
    </form>
  </Dialog>;
}
