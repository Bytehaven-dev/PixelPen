import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent, ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlignCenter, AlignLeft, AlignRight, ArrowDown, ArrowDownLeft, ArrowDownRight, ArrowLeft,
  ArrowRight, ArrowUp, ArrowUpLeft, ArrowUpRight, Box, Boxes, CircleDot, Download, FileImage, Film, FolderOpen, Gamepad2,
  Grid2X2, Image, Layers, Maximize2, Palette, Plus, Repeat2, Scissors, SlidersHorizontal, Sparkles,
  SunMedium, Type, Wand2,
} from "lucide-react";
import { Dialog, label, templateOptions } from "./ui";
import { confirmationEvents, useConfirmationGuard, useConfirmFocus } from "./components/confirmation";
import type { Answer, CloseRecovery } from "./app/model";
import type { TemplateKind } from "./ui";
import {
  ColorChipInput, FillSlider, ScrubNumber, SegmentedControl, ToggleChip, ToggleSwitch, VisualSelect,
} from "./components/ui/Controls";
import type { VisualSelectOption } from "./components/ui/Controls";
import { AspectPreview, NeighborGlyph, OutlinePlacementGlyph, PackingLayoutGlyph } from "./components/ui/PixelGlyphs";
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
import { clamp, rgba, colorHex } from "./model";
import { tryNormalizeColor } from "./core/colorInput";
import { AppError, toAppError, type Result } from "./core/errors";
import { toUserMessage } from "./core/errorMessages";
import { validatePixelTextSize, rasterizePixelTextResult, renderPixelTextMask } from "./core/drawing/pixelText";
import type { PixelTextOptions, PixelTextRaster } from "./core/drawing/pixelText";
import { tryRunRasterJob } from "./core/fx/rasterRunner";
import type { OperationKind, OperationValues } from "./core/fx/rasterJob";
import { filterAccess, filterDefaults } from "./core/fx/rasterJob";
import { rasterScope, rasterTargets } from "./core/selection/rasterTargets";
import { parseColor, tryParseColor, unpackRgba } from "./core/palette/color";
import { tryExtractPaletteFromPixels } from "./core/palette/ops";
import type { BatchCelOperation, BatchCelScope } from "./core/selection/batchTransform";
import type { SelectionStrokePlacement } from "./core/selection/modify";
import { t } from "./core/i18n";
import type { DefaultCanvas } from "./core/settings";
import { MAX_CUSTOM_BRUSHES, MAX_SIDE } from "./core/types";
import type { AnimationTag, ExportProfile, ExportTarget, LiveLayerFx, MaterialChannel, PackingOptions, PixelDocument, Pixels, Point, SelectionMask } from "./core/types";
import { idAllocator } from "./core/layers/edit";
import { atlasMaterials } from "./core/atlasMaterials";
import { MAX_ATLAS_SIDE } from "./core/atlasLayout";
import { atlasSources, buildAtlasPreview, buildTilePreview } from "./core/atlasPreview";
import { cleanExportProfile, defaultExportBase, exportBaseKey, exportFormat, exportProfileChanged, framePacking,
  MAX_GRID_COLUMNS, resolveExportPacking, validExportBase, validGridColumns } from "./core/exportProfile";
import { supportsLightingBake } from "./core/pbr/bakeLighting";
import type { PbrLightingView } from "./core/pbr/lightingView";
import { ExportLighting, useExportLighting, type LightingOutput } from "./components/ExportLighting";
import { basename, stem } from "./native";
import { createPlaybackPlan, gifDurationMs, type PlaybackTag } from "./core/timeline/playback";
import { planFrameAlignment, type GroundAlignMode, type PositionPlan } from "./core/timeline/ops";
import { usePositionReview } from "./components/PositionReview";
import { previewExportProfile } from "./core/bridge";
import type { OneOffExport, PlannedOutput } from "./core/bridge";
import { reviewSyncProfiles, type SyncReview } from "./core/profileSync";
import {
  tryDetectSheetGridRects, tryDetectSmartSheetRects, gridRemainder,
  tryReadSheetImage, sliceFramePixels, trySliceSheetToDocument, SMART_FRAME_MS,
} from "./core/sheetSlicer";
import { recordDiagnostic } from "./core/diagnostics";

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

const TARGET_PAIR_LABELS: Record<ExportTarget, readonly [string, string]> = {
  "png-sheet": ["PNG 图集", "PNG sprite sheet"],
  "png-sequence": ["PNG 序列", "PNG sequence"],
  gif: ["GIF 动画", "GIF animation"],
  "godot-spriteframes": ["Godot SpriteFrames", "Godot SpriteFrames"],
  "godot-tileset": ["Godot TileSet", "Godot TileSet"],
  "unity-2d": ["Unity 2D", "Unity 2D"],
  "unreal-paper2d": ["Unreal Paper2D", "Unreal Paper2D"],
  "aseprite-json": ["Aseprite JSON", "Aseprite JSON"],
  "tiled-tsx": ["Tiled TSX", "Tiled TSX"],
  "tiled-tmx": ["Tiled TMX", "Tiled TMX"],
  "godot-tilemap": ["Godot TileMapLayer", "Godot TileMapLayer"],
  "ldtk-json": ["LDtk JSON", "LDtk JSON"],
  apng: ["APNG 动画", "APNG animation"],
  webp: ["WebP 动画", "WebP animation"],
};
type ExportChoice = ExportTarget | "current-png";
function targetLabel(target: ExportChoice) {
  if (target === "current-png") return label("当前帧 PNG", "Current frame PNG");
  return label(...TARGET_PAIR_LABELS[target]);
}

export type { OneOffExport };

type ExportIntent = "export" | "save-export" | "save";
type ExportConfirmation = { intent: ExportIntent; overwrite: boolean; warning?: string };
type OutputReview = { files: PlannedOutput[]; confirm?: ExportConfirmation; sync?: SyncReview };

function ExportOutputList({ review, busy, back }: {
  review: OutputReview; busy: boolean; back: () => void;
}) {
  const { files, sync } = review;
  const existing = files.filter((file) => file.version !== null).length;
  const conflicts = files.filter((file) => file.conflict).length;
  const reason = {
    duplicate: label("输出重名", "Duplicate name"),
    notFile: label("目标不是文件", "Not a file"),
    symlink: label("符号链接", "Symbolic link"),
    readOnly: label("只读文件", "Read-only file"),
  };
  const pane = useRef<HTMLElement>(null);
  useEffect(() => { pane.current?.scrollIntoView({ block: "nearest" }); }, [review]);
  return <aside className="export-preview-pane" ref={pane} aria-label={label("输出清单", "Output files")}>
    <div className="export-preview-head">
      <strong>{label(`输出清单 · ${files.length} 个文件`, `Output files · ${files.length}`)}</strong>
      {!review.confirm && <button className="secondary" type="button" disabled={busy} onClick={back}>{label("返回预览", "Back to preview")}</button>}
    </div>
    <div role={conflicts || review.confirm ? "alert" : "status"} style={{ color: conflicts ? "var(--danger)" : existing ? "var(--warning)" : undefined }}>
      {conflicts ? label(`${conflicts} 项冲突，请调整输出设置。`, `Resolve ${conflicts} output ${conflicts === 1 ? "conflict" : "conflicts"} to export.`)
        : review.confirm?.overwrite ? label(`将覆盖 ${existing} 个已有文件，是否继续？`, `Overwrite ${existing} existing ${existing === 1 ? "file" : "files"}?`)
        : label(`新建 ${files.length - existing} · 已存在 ${existing}`, `${files.length - existing} new · ${existing} existing`)}
    </div>
    <div style={{ maxHeight: "min(340px, 44vh)", overflow: "auto", scrollbarGutter: "stable", userSelect: "text", overflowWrap: "anywhere", fontSize: "var(--font-control)" }}>
      {!!sync?.automatic.unverified.length && <div role="alert" style={{ color: "var(--warning)" }}>
        {label("无法核对自动同步预设", "Could not check sync profiles")} · {sync.automatic.unverified.join(", ")}
      </div>}
      {!!sync?.manual.unverified.length && <div role="alert" style={{ color: "var(--warning)" }}>
        {label("无法核对手动同步预设", "Could not check manual sync profiles")} · {sync.manual.unverified.join(", ")}
      </div>}
      {files.map(({ path, size, firstFrame, lastFrame, version, conflict }, index) =>
        <div key={index} style={{ borderTop: "1px solid var(--border-subtle)", padding: "7px 0" }}>
          <div className="mono">{path}</div>
          {sync?.automatic.matches.has(path) && <strong style={{ display: "block", color: "var(--warning)" }}>
            {label("保存时自动同步可能覆盖", "Sync on save may overwrite")} · {sync.automatic.matches.get(path)?.join(", ")}
          </strong>}
          {sync?.manual.matches.has(path) && <strong style={{ display: "block", color: "var(--warning)" }}>
            {label("手动同步可能覆盖", "Manual sync may overwrite")} · {sync.manual.matches.get(path)?.join(", ")}
          </strong>}
          <div style={{ marginTop: 4, color: "var(--muted)" }}>
            <strong style={{ color: conflict ? "var(--danger)" : version !== null ? "var(--warning)" : "var(--accent-text)" }}>
              {conflict ? reason[conflict] : version !== null ? label("已存在", "Exists") : label("新建", "New")}
            </strong>
            {size && ` · ${size[0]}×${size[1]} px`} · {firstFrame === lastFrame
              ? label(`第 ${firstFrame + 1} 帧`, `Frame ${firstFrame + 1}`)
              : label(`第 ${firstFrame + 1}–${lastFrame + 1} 帧`, `Frames ${firstFrame + 1}–${lastFrame + 1}`)}
          </div>
        </div>)}
    </div>
  </aside>;
}

type ExportAction = ExportIntent | "preview" | "confirm";
type ExportStatus = { text: string; error: boolean };

function exportNameMessage() {
  return label("请缩短或更换文件名，避开 CON 等保留名、非法字符和末尾的句点。",
    "Shorten or change the filename. Avoid reserved names such as CON, invalid characters and trailing periods.");
}

function exportFailure(cause: unknown, fallback = "IO"): ExportStatus | undefined {
  const error = toAppError(cause, fallback);
  if (error.kind === "cancelled") {
    return { text: label("已取消，未写入任何文件。", "Cancelled. No files were written."), error: false };
  }
  // Generated companion names also pass through native validate_component.
  const invalidName = error.code === "INVALID_INPUT" && error.message.startsWith("Invalid output filename or base name:");
  return { text: invalidName ? exportNameMessage() : toUserMessage(error), error: true };
}

function ExportActions({ confirm, saveWithExport, nameCopy, working, disabled, close, execute, status, summary }: {
  status?: ExportStatus;
  summary?: string;
  confirm?: ExportConfirmation; saveWithExport: boolean; nameCopy: () => void;
  working?: ExportAction; disabled: boolean; close: () => void; execute: (action: ExportAction) => void;
}) {
  const focus = useConfirmFocus(!!confirm);
  const guard = useConfirmationGuard(!!confirm);
  const saveAndExport = label("保存预设并导出", "Save profile and export");
  const confirmText = confirm?.intent === "save" ? label("仅保存预设", "Save profile only")
    : confirm?.intent === "save-export" ? (confirm.overwrite ? label("保存预设并覆盖导出", "Save profile and overwrite")
      : label("仍保存预设并导出", "Save and export anyway"))
    : confirm?.overwrite ? label("确认覆盖并导出", "Overwrite and export") : label("仍用此名称导出", "Export with this name");
  return <div className="dialog-footer" {...confirmationEvents} onPointerDownCapture={guard.onPointerDownCapture}>
    {confirm?.warning ? <span role="alert" className="export-sync-warning">{confirm.warning}</span>
      : status ? <output className={status.error ? "export-result field-error" : "export-result"} role={status.error ? "alert" : "status"}>{status.text}</output>
      : summary && <span className="export-summary">{summary}</span>}
    {confirm ? <>
      <button ref={focus.cancel} type="button" className="secondary" disabled={!!working} onClick={close}
        onKeyDown={guard.onCancelKeyDown}>{label("取消", "Cancel")}</button>
      {confirm.warning && <button type="button" className="secondary" disabled={disabled || guard.guarded} onClick={nameCopy}>
        {label("另存单次副本…", "Name a copy…")}</button>}
      <button type="button" className={confirm.overwrite ? "danger" : "primary"} disabled={disabled || guard.guarded} onClick={() => execute("confirm")}>
        {working ? label("正在导出…", "Exporting…") : confirmText}</button>
    </> : <>
      <button type="button" className="secondary export-close" disabled={working === "export" || working === "save-export"}
        onClick={close}>{label("关闭", "Close")}</button>
      <button className="secondary" type="button" disabled={disabled} onClick={() => execute("preview")}
        aria-description={label("检查文件路径、尺寸和同名冲突", "Check file paths, sizes and name conflicts")}>
        {working === "preview" ? label("正在检查…", "Checking…") : label("输出清单", "Output files")}</button>
      {saveWithExport && <button className="secondary" type="button" disabled={disabled} onClick={() => execute("export")}>
        {working === "export" ? label("正在导出…", "Exporting…") : label("仅本次导出", "Export once")}</button>}
      <button ref={focus.trigger} type="submit" className="primary" disabled={disabled}>
        <Download size={15} aria-hidden />
        {working === "save-export" || (!saveWithExport && working === "export") ? label("正在导出…", "Exporting…")
          : saveWithExport ? saveAndExport : label("立即导出", "Export now")}</button>
    </>}
  </div>;
}

function defaultProfile(path: string | null): ExportProfile {
  return {
    id: crypto.randomUUID(), name: targetLabel("png-sheet"), target: "png-sheet", outputDir: path ? "." : "", baseName: "",
    packingOptions: { layout: "packed", trim: true, padding: 1, extrude: 0, dedup: true, pot: false, layerSplit: "merged", scale: 1 },
    engineOptions: {}, autoSyncOnSave: false,
  };
}

function fitPreviewFrame(width: number, height: number) {
  return { aspectRatio: `${width} / ${height}`, width: `min(100cqw, ${100 * width / height}cqh)` };
}

export function ExportDialog({ doc, path, frame, selectedTagId, lightingView, previewVariantId = null, drawing,
  previewLoop, selectedFrameIds, createdTag,
  slotItems, profileId, currentPng: startCurrentPng = false, cancel, saveProfile, deleteProfile, run }: Buttons & {
  doc: PixelDocument; path: string | null; frame: number;
  selectedTagId?: string | null;
  previewLoop?: PlaybackTag;
  selectedFrameIds?: readonly string[];
  createdTag?: AnimationTag;
  lightingView?: PbrLightingView;
  previewVariantId?: string | null;
  drawing?: boolean;
  slotItems?: boolean;
  profileId?: string;
  currentPng?: boolean;
  saveProfile: (profile: ExportProfile) => boolean;
  deleteProfile: (id: string) => void;
  run: (profile: ExportProfile, options: OneOffExport, approved: PlannedOutput[], source: PixelDocument) => Promise<Result<string>>;
}) {
  function projectProfile(id?: string) {
    return (id === undefined ? doc.exportProfiles[0] : doc.exportProfiles.find(item => item.id === id)) ?? defaultProfile(path);
  }
  // A current-frame PNG is a temporary png-sheet job, never a project profile.
  function currentPngProfile(draft?: ExportProfile): ExportProfile {
    const base = defaultProfile(path);
    return { ...base, name: targetLabel("current-png"), baseName: draft?.baseName ?? "",
      outputDir: draft?.outputDir ?? base.outputDir };
  }
  function initialProfile() {
    if (startCurrentPng) return currentPngProfile();
    if (!slotItems) return projectProfile(profileId);
    const base = defaultProfile(path);
    return { ...base, packingOptions: { ...base.packingOptions, layerSplit: "bySlotItem" as const } };
  }
  function initialOneOff(): OneOffExport {
    return { paletteMode: "diffuse", variantId: previewVariantId ?? undefined };
  }
  const [currentPng, setCurrentPng] = useState(startCurrentPng);
  const [profile, setProfile] = useState<ExportProfile>(initialProfile);
  const [scope, setScope] = useState<"all" | "current" | "tag">(startCurrentPng ? "current" : "all");
  const [tagId, setTagId] = useState<string>();
  const [previewStep, setPreviewStep] = useState(0);
  const [sourceIndex, setSourceIndex] = useState(0);
  const [oneOff, setOneOff] = useState<OneOffExport>(initialOneOff);
  const [lighting, setLightingOutput] = useState<LightingOutput | undefined>(startCurrentPng ? { mode: "base" } : undefined);
  const [temporaryEngine, setTemporaryEngine] = useState<Pick<ExportProfile["engineOptions"], "unityUrpLit" | "godotCanvasSpecular">>();
  // A temporary material edit must not dirty the profile or roll back unrelated PPU/path edits on reset.
  function setLighting(next?: LightingOutput) {
    if (!next || next.mode === "base") setTemporaryEngine(undefined);
    setLightingOutput(next);
  }
  const outputEngine = useMemo(() => temporaryEngine ? { ...profile.engineOptions, ...temporaryEngine } : profile.engineOptions,
    [profile.engineOptions, temporaryEngine]);
  const [previewMap, setPreviewMap] = useState<MaterialChannel | "diffuse">("diffuse");
  const bake = lighting?.mode === "bake";
  const [previewZoom, setPreviewZoom] = useState<"fit" | "1" | "2">("fit");
  const [showBounds, setShowBounds] = useState(true);
  const [status, setStatus] = useState<ExportStatus>();
  const [working, setWorking] = useState<ExportAction>();
  const busy = Boolean(working);
  const [review, setReview] = useState<OutputReview>();
  const requestId = useRef(0);
  const publishing = useRef(false);
  const baseField = useRef<HTMLInputElement>(null);
  const [followChoice, setFollowChoice] = useState<boolean>();
  useLayoutEffect(() => setFollowChoice(undefined), [profile.id]);
  const [choosing, setChoosing] = useState(false);
  const patch = (change: Partial<ExportProfile>) => {
    setStatus(undefined);
    setProfile((previous) => ({ ...previous, ...change }));
  };
  const packing = (change: Partial<PackingOptions>) => {
    setStatus(undefined);
    setProfile((previous) => ({ ...previous, packingOptions: { ...previous.packingOptions, ...change } }));
  };
  const storedProfile = doc.exportProfiles.find(({ id }) => id === profile.id);
  const saved = !!storedProfile;
  const defaultBase = defaultExportBase(path ? stem(path) || basename(path) : doc.name);
  // Empty names in existing projects deliberately follow the file stem. A new
  // preset pins the previewed name across the project's first Save As.
  const followName = followChoice ?? (storedProfile?.baseName === "");
  const draft = { ...profile, baseName: followName ? "" : profile.baseName.trim() || defaultBase };
  const p = useMemo(() => bake ? { ...profile.packingOptions, layerSplit: "merged" as const } : profile.packingOptions,
    [bake, profile.packingOptions]);
  const format = useMemo(() => resolveExportPacking(profile.target, p, scope === "current"), [profile.target, p, scope]);
  const { animationTarget, mapTarget, tileTarget, framePreview, showColumns, issue, output } = format;
  const savedProfile = lighting ? undefined : cleanExportProfile(draft, format.preset);
  const exportProfile = cleanExportProfile(lighting ? { ...profile, engineOptions: outputEngine,
    baseName: followName ? "" : profile.baseName, autoSyncOnSave: false } : draft, output);
  const sameDestination = !!storedProfile && !!exportProfile
    && exportBaseKey(storedProfile, path, defaultBase) === exportBaseKey(exportProfile, path, defaultBase);
  const changed = !!savedProfile && exportProfileChanged(storedProfile, savedProfile);
  const saveWithExport = changed && (profile.autoSyncOnSave || !!storedProfile?.autoSyncOnSave);
  const tileTags = tileTarget && p.layerSplit === "byTag" && doc.tags.length > 0;
  const showSheet = !framePreview && !mapTarget;
  const sources = useMemo(() => atlasSources(doc, p.layerSplit, frame, mapTarget || scope === "current", mapTarget),
    [mapTarget, doc, p.layerSplit, frame, scope]);
  const source = sources[sourceIndex] ?? sources[0];
  const repeatedNames = new Set(sources.map(item => item.name)).size !== sources.length;
  const sourceOptions = sources.map((item, index) => {
    const range = !tileTarget && showSheet && item.first !== undefined && item.last !== undefined && item.last > item.first
      ? label(`第 ${item.first + 1}–${item.last + 1} 帧`, `Frames ${item.first + 1}–${item.last + 1}`)
      : tileTarget || !showSheet || scope === "current" || item.first !== undefined
        ? label(`第 ${item.frame + 1} 帧`, `Frame ${item.frame + 1}`) : undefined;
    const name = item.name?.trim() || label("未命名", "Untitled");
    return { value: String(index), label: [repeatedNames ? `${index + 1}. ${name}` : name, range].filter(Boolean).join(" · ") };
  });
  const mergedAnimation = animationTarget && p.layerSplit === "merged";
  // A one-off bake forces a merge, but must not add a range to a split preset.
  const allowPlaybackRange = mergedAnimation && profile.packingOptions.layerSplit === "merged";
  const playbackTag = useMemo<AnimationTag | undefined>(() => {
    if (!allowPlaybackRange) return;
    if (createdTag && doc.tags.includes(createdTag)) return createdTag;
    let range = previewLoop;
    if (selectedFrameIds?.length) {
      const from = doc.frames.findIndex(item => item.id === selectedFrameIds[0]);
      // A tag is contiguous. Never silently include gaps or substitute an older loop.
      if (from < 0 || !selectedFrameIds.every((id, i) => doc.frames[from + i]?.id === id)) return;
      range = { from, to: from + selectedFrameIds.length - 1, direction: "forward", loop: true };
    }
    if (!range) return doc.tags.find(item => item.id === selectedTagId);
    const used = [...doc.tags.map(item => item.id), ...Object.keys(doc.metadata.tagPlays ?? {})];
    const id = idAllocator(`export_range_${range.from}_${range.to}`, used)();
    const name = selectedFrameIds?.length ? label("所选帧", "Selected frames") : label("临时循环", "Preview loop");
    return { ...range, id, name, color: "#30d158" };
  }, [allowPlaybackRange, doc.tags, doc.frames, doc.metadata.tagPlays, selectedTagId, createdTag, previewLoop, selectedFrameIds]);
  const virtualTag = playbackTag && !doc.tags.includes(playbackTag) ? playbackTag : undefined;
  const tagChoices = virtualTag ? [virtualTag, ...doc.tags] : doc.tags;
  const tagScope = animationTarget && scope === "tag";
  const tag = tagScope && mergedAnimation ? tagChoices.find(item => item.id === tagId) : undefined;
  // Only the selected one-off range enters the bake, preview and publication packet.
  const rangeDoc = useMemo(() => tag && tag === virtualTag ? { ...doc, tags: [...doc.tags, tag] } : doc,
    [doc, tag, virtualTag]);
  const tagPlays = tag?.loop && doc.metadata.tagPlays && Object.hasOwn(doc.metadata.tagPlays, tag.id)
    ? doc.metadata.tagPlays[tag.id] : undefined;
  const clip = useMemo(() => tag ? createPlaybackPlan(doc.frames, tag, tagPlays) : undefined, [doc.frames, tag, tagPlays]);
  const gifMs = profile.target === "gif" && clip ? gifDurationMs(clip.totalMs) : undefined;
  const step = Math.min(previewStep, Math.max(0, (clip?.steps.length ?? 1) - 1));
  const previewFrame = clip?.steps[step]?.frameIndex ?? source?.frame ?? frame;
  const direction = tag?.direction === "reverse" ? label("倒放", "Reverse")
    : tag?.direction === "pingpong" ? label("往返", "Ping-pong") : label("正放", "Forward");
  const canPickTag = mergedAnimation && tagChoices.length > 0;
  const exportFrame = mapTarget || (tileTarget && !tileTags) || scope === "current" ? frame : undefined;
  const paletteMode = bake || mapTarget || animationTarget ? "diffuse" : oneOff.paletteMode;
  const exportVariant = !bake && !mapTarget && oneOff.paletteMode === "diffuse" ? oneOff.variantId : undefined;
  const lightingIssue = drawing
    ? label("请等待当前标签的 Agent 作画完成。", "Wait for Agent drawing to finish on this tab.")
    : tagScope && !tag ? label("请重新选择动画 Tag。", "Choose an animation tag again.") : undefined;
  const { doc: exportDoc, error: lightingError } = useExportLighting({
    doc: rangeDoc, view: lightingView, settings: lighting, frame: exportFrame, tagId: tag?.id,
    variantId: bake ? previewVariantId ?? undefined : exportVariant, layerSplit: p.layerSplit, paletteMode, tileTarget,
  }, lightingIssue);
  const channels = useMemo(() => exportDoc && !animationTarget && !mapTarget
    ? atlasMaterials(exportDoc).map(map => map.channel) : [], [exportDoc, animationTarget, mapTarget]);
  const previewChannel = previewMap !== "diffuse" && channels.includes(previewMap) ? previewMap : undefined;
  const tilePreview = useMemo(() => tileTarget && output && exportDoc
    ? buildTilePreview(exportDoc, output, source, exportVariant, profile.target === "tiled-tsx", false, previewChannel, outputEngine) : undefined,
    [tileTarget, profile.target, outputEngine, exportDoc, output, source, exportVariant, previewChannel]);
  const invalidSlot = p.layerSplit === "bySlotItem" && doc.layers.some(layer =>
    layer.kind === "group" && layer.groupMode === "slot" && (layer.parentId !== null || layer.clippingMask));
  const previewError = invalidSlot ? "slot" : source ? tilePreview?.tileError : "empty";
  useLayoutEffect(() => {
    setReview(undefined);
    return () => { requestId.current += 1; };
  }, [exportDoc, path, profile, outputEngine, frame, oneOff, scope, tagId, followName]);
  function changeScope(next: "all" | "current" | "tag", requestedTagId = tagId) {
    if (next === "tag") {
      const preferred = tagChoices.find(item => item.id === requestedTagId);
      setTagId((preferred ?? playbackTag ?? doc.tags[0])?.id);
    }
    setScope(next);
    setPreviewStep(0);
    setSourceIndex(0);
    setStatus(undefined);
  }
  function loadProfile(next: ExportProfile, asCurrentPng = false) {
    setCurrentPng(asCurrentPng);
    setProfile(next);
    setLighting(asCurrentPng ? { mode: "base" } : undefined);
    setPreviewMap("diffuse");
    setTagId(undefined);
    setOneOff(asCurrentPng ? { paletteMode: "diffuse", variantId: oneOff.variantId } : initialOneOff());
    changeScope(asCurrentPng ? "current" : "all");
  }
  const absolute = /^(?:[a-z]:[\\/]|[\\/]{2}|\/)/i.test(profile.outputDir.trim());
  const canRun = exportDoc && exportProfile?.name && exportProfile.outputDir && (path || absolute) && !previewError
    && (!tagScope || (canPickTag && Boolean(clip?.steps.length)))
    && (!mapTarget || doc.layers.some(({ kind }) => kind === "tilemap"))
    && (p.layerSplit !== "bySlotItem" || (!mapTarget && doc.layers.some(({ groupMode }) => groupMode === "slot")));
  function close() {
    // A preview is disposable. Once submitted, keep the dialog until the file
    // result and any requested profile edit have both been handled.
    if (publishing.current) return;
    if (!review?.confirm) {
      requestId.current++;
      cancel();
    } else if (!busy) setReview(undefined);
  }
  const options: OneOffExport = {
    asepriteFormat: profile.target === "aseprite-json" ? oneOff.asepriteFormat : undefined,
    frame: exportFrame,
    tagId: tag?.id,
    paletteMode,
    variantId: exportVariant,
  };
  // The PXP profile has no one-off fields. Show only overrides that actually
  // reach the exporter, including an active skin picked outside this dialog.
  const differences: [string, string][] = [];
  if (tag) differences.push(["Tag " + tag.name, label("全部帧", "all frames")]);
  else if (exportFrame !== undefined && !mapTarget && (!tileTarget || tileTags)) differences.push([
    label(`第 ${exportFrame + 1} 帧`, `frame ${exportFrame + 1}`),
    tileTags ? label("每个 Tag 的来源帧", "each tag’s source frame")
      : p.layerSplit === "byTag" && doc.tags.length ? label("各 Tag 的完整范围", "each full tag") : label("全部帧", "all frames"),
  ]);
  const skinId = bake ? previewVariantId : exportVariant;
  const skin = skinId && doc.paletteVariants.find(item => item.id === skinId);
  if (skin || options.paletteMode === "variants" || options.paletteMode === "lut") differences.push([
    skin ? label(`皮肤「${skin.name}」`, `skin “${skin.name}”`) : options.paletteMode === "lut" ? "LUT" : label("全皮肤", "all skins"),
    label("主调色板", "the main palette"),
  ]);
  if (options.asepriteFormat === "array") differences.push(["Aseprite Array", "Aseprite Hash"]);
  if (lighting && !currentPng) differences.push([label("临时光照与材质", "temporary lighting and materials"), label("工程设置", "project settings")]);
  const oneOffNotice = differences.length ? label(
    `仅本次使用${differences.map(([once]) => once).join("、")}。预设同步使用${differences.map(([, sync]) => sync).join("、")}。`,
    `This export uses ${differences.map(([once]) => once).join(", ")}. Sync uses ${differences.map(([, sync]) => sync).join(", ")}.`,
  ) : undefined;
  function syncWarning(intent: ExportIntent, sync?: SyncReview) {
    if (intent === "save") return oneOffNotice;
    const automatic = sync?.automatic.matches.size || sync?.automatic.unverified.length;
    const manual = sync?.manual.matches.size || sync?.manual.unverified.length;
    if (!automatic && !manual) return;
    const notice = oneOffNotice ?? (intent === "export"
      ? label("本次导出不会修改预设。", "This export leaves saved profiles unchanged.")
      : label("请核对同步预设或另存单次副本。", "Check sync profiles or name a copy."));
    return (automatic ? label("保存工程时可能覆盖同名文件。", "Saving the project may overwrite matching files. ") : "")
      + (manual ? label("手动同步可能覆盖同名文件。", "Manual sync may overwrite matching files. ") : "") + notice;
  }
  function nameCopy() {
    // Keep the one-off settings and detach from the original auto-sync profile.
    setReview(undefined);
    setStatus(undefined);
    setProfile({ ...profile, id: crypto.randomUUID(), autoSyncOnSave: false,
      baseName: (draft.baseName || defaultBase) + "_once" });
    requestAnimationFrame(() => {
      baseField.current?.focus();
      baseField.current?.select();
    });
  }
  async function execute(action: ExportAction) {
    const intent = action === "confirm" ? review?.confirm?.intent : action;
    if (!intent || !canRun || !exportDoc || !exportProfile || busy || choosing) return;
    const save = intent === "save-export" || intent === "save";
    if (save && !savedProfile) return;
    if (!validExportBase(exportProfile.baseName)) {
      setReview(undefined);
      setStatus({ text: exportNameMessage(), error: true });
      baseField.current?.focus();
      return;
    }
    if (intent === "save" && !changed) {
      setStatus({ text: label("工程预设没有更改。", "Profile unchanged."), error: false });
      return;
    }
    const id = requestId.current;
    setWorking(intent === "save" ? action : "preview");
    setStatus(undefined);
    try {
      const files = action === "confirm" && review ? review.files
        : intent === "save" ? [] : await previewExportProfile(exportDoc, path, exportProfile, options);
      if (id !== requestId.current) return;
      if (!Array.isArray(files)) {
        setReview(undefined);
        setStatus(exportFailure(files, "INVALID_INPUT"));
        return;
      }
      if (intent !== "save" && !files.length) {
        setReview(undefined);
        setStatus({ text: label("预设没有输出文件。", "This profile has no output files."), error: true });
        return;
      }
      if (files.some(file => file.conflict)) {
        setReview({ files });
        return;
      }
      if (action !== "confirm") {
        // A replaced or unmodified preset cannot overwrite a different version of itself.
        const skip = save || (!changed && !oneOffNotice) ? storedProfile : undefined;
        // When saving a preset with one-off overrides, compare against its new
        // persistent settings as well as the other profiles in the project.
        const syncDoc = intent === "save-export" && savedProfile && oneOffNotice
          ? { ...doc, exportProfiles: [...doc.exportProfiles.filter(item => item !== storedProfile), savedProfile] } : doc;
        const sync = files.length && syncDoc.exportProfiles.some(item => item !== skip)
          ? await reviewSyncProfiles(syncDoc, path, files, skip, previewExportProfile, () => id === requestId.current) : undefined;
        if (id !== requestId.current) return;
        if (intent === "preview") {
          setReview({ files, sync });
          return;
        }
        const overwrite = files.some(file => file.version !== null);
        const warning = syncWarning(intent, sync);
        if (overwrite || warning) {
          setReview({ files, sync, confirm: { intent, overwrite, warning } });
          return;
        }
      }
      // Publication checks the original document revision. Only a successful
      // export may add the profile edit, never preview, cancellation or failure.
      if (intent !== "save") {
        publishing.current = true;
        setWorking(action);
      }
      const published = intent === "save" ? undefined : await run(exportProfile, options, files, exportDoc);
      if (id !== requestId.current) return;
      setReview(undefined);
      if (published && !published.ok) {
        setStatus(exportFailure(published.error));
        return;
      }
      let text = published?.value ?? "";
      if (save && savedProfile && changed) {
        if (!saveProfile(savedProfile)) {
          const message = text
            ? label("文件已导出，预设未保存。请检查工程后重试。", "Files exported, but the profile was not saved. Check the project and retry.")
            : label("预设未保存，请检查工程后重试。", "Profile not saved. Check the project and retry.");
          setStatus({ text: message, error: true });
          return;
        }
        setProfile(savedProfile);
        text = label("已更新工程预设，保存工程后写入文件。", "Profile updated. Save the project to keep it.") + (text ? " " + text : "");
      } else if (saveWithExport) text = label("仅本次导出，未更改工程预设。", "Exported once. Project profiles unchanged.") + " " + text;
      setStatus({ text, error: false });
    } catch (error) {
      if (id !== requestId.current) return;
      setReview(undefined);
      setStatus(exportFailure(error));
    } finally {
      publishing.current = false;
      setWorking(undefined);
    }
  }
  async function browse() {
    setChoosing(true);
    try {
      const target = await open({ directory: true, title: label("选择导出目录", "Choose an export folder"), defaultPath: absolute ? profile.outputDir : undefined });
      if (typeof target === "string") patch({ outputDir: target });
    } catch (error) { setStatus(exportFailure(error)); }
    finally { setChoosing(false); }
  }
  function changeTarget(target: ExportChoice) {
    if (target === "current-png") {
      loadProfile(currentPngProfile(saved ? undefined : profile), true);
      return;
    }
    if (currentPng) {
      setCurrentPng(false);
      setLighting(undefined);
      changeScope("all");
    }
    setSourceIndex(0);
    const next = exportFormat(target);
    if (next.mapTarget || (bake && !supportsLightingBake(target)) || (!bake && next.animationTarget)) setLighting(undefined);
    const tile = next.tileTarget || next.mapTarget;
    const merged = tile || next.animationTarget;
    patch({
      target,
      // Store the new-profile PPU even if the field is never edited. Legacy profiles
      // without PPU keep the exporter's historical 16 pixels per world unit.
      ...(target === "unity-2d" && profile.engineOptions.ppu == null
        ? { engineOptions: { ...profile.engineOptions, ppu: 32 } } : {}),
      name: !currentPng && (saved || (profile.name !== TARGET_PAIR_LABELS[profile.target][0] && profile.name !== TARGET_PAIR_LABELS[profile.target][1]))
        ? profile.name : targetLabel(target),
      packingOptions: { ...p, columns: validGridColumns(p.columns) ? p.columns : undefined,
        ...(tile ? { layout: "grid" as const, trim: false, dedup: false, extrude: 1 } : {}),
        // Keep a one-off bake's forced merge out of the normal PNG draft.
        layerSplit: merged ? "merged" : profile.packingOptions.layerSplit },
    });
    if (merged) setOneOff({ paletteMode: "diffuse", variantId: oneOff.variantId });
    if (scope === "tag" && !next.animationTarget) changeScope("all");
    setStatus(undefined);
  }
  const targetOptions: VisualSelectOption<ExportChoice>[] = [
    { value: "png-sheet", label: targetLabel("png-sheet"), group: label("图像与动画", "Images & animation"), icon: <Image size={14} /> },
    { value: "current-png", label: targetLabel("current-png"), group: label("图像与动画", "Images & animation"), icon: <FileImage size={14} /> },
    { value: "png-sequence", label: targetLabel("png-sequence"), group: label("图像与动画", "Images & animation"), icon: <Boxes size={14} /> },
    { value: "gif", label: targetLabel("gif"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "apng", label: targetLabel("apng"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "webp", label: targetLabel("webp"), group: label("图像与动画", "Images & animation"), icon: <Film size={14} /> },
    { value: "aseprite-json", label: targetLabel("aseprite-json"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Box size={14} /> },
    { value: "godot-spriteframes", label: targetLabel("godot-spriteframes"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "godot-tileset", label: targetLabel("godot-tileset"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "godot-tilemap", label: targetLabel("godot-tilemap"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "unity-2d", label: targetLabel("unity-2d"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "unreal-paper2d", label: targetLabel("unreal-paper2d"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Gamepad2 size={14} /> },
    { value: "tiled-tsx", label: targetLabel("tiled-tsx"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "tiled-tmx", label: targetLabel("tiled-tmx"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
    { value: "ldtk-json", label: targetLabel("ldtk-json"), group: label("游戏引擎与生态", "Game engines & tools"), icon: <Grid2X2 size={14} /> },
  ];
  const profileOptions: VisualSelectOption<string>[] = [
    { value: "", label: label("新预设 / 单次导出", "New / one-off"), icon: <Plus size={14} /> },
    ...doc.exportProfiles.map(({ id, name }) => ({ value: id, label: name, icon: <Download size={14} /> })),
  ];
  const splitOptions: VisualSelectOption<PackingOptions["layerSplit"]>[] = [
    { value: "merged", label: label("合并可见层", "Merge visible"), icon: <Layers size={14} /> },
    { value: "byTopLevelLayer", label: label("按顶层图层", "By top-level layer"), icon: <Layers size={14} /> },
    { value: "byTag", label: label("按动画标签", "By tag"), icon: <Film size={14} /> },
    { value: "bySlotItem", label: label("按槽位部件", "By slot item"), icon: <Boxes size={14} />, disabled: mapTarget },
  ];
  const layoutCards: Array<{ value: PackingOptions["layout"]; label: string }> = [
    { value: "packed", label: label("紧密打包", "Packed") },
    { value: "grid", label: label("固定网格", "Grid") },
    { value: "stripH", label: label("横向条带", "H-Strip") },
    { value: "stripV", label: label("纵向条带", "V-Strip") },
  ];
  const atlasPreview = useMemo(() => {
    if (!output || !exportDoc) return null;
    if (tilePreview) return tilePreview;
    return buildAtlasPreview(exportDoc, mapTarget ? framePacking(output) : output, {
      source, diffuseOnly: animationTarget || mapTarget, previewChannel, target: profile.target, engineOptions: outputEngine,
      frame: !showSheet || scope === "current" ? previewFrame : undefined,
      variantId: exportVariant ?? null,
    });
  }, [exportDoc, output, showSheet, mapTarget, animationTarget, scope, previewFrame, source, exportVariant, tilePreview, previewChannel,
    profile.target, outputEngine]);
  const atlasCanvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = atlasCanvasRef.current;
    if (!canvas || !atlasPreview || atlasPreview.overLimit || atlasPreview.tileError) return;
    canvas.width = atlasPreview.width;
    canvas.height = atlasPreview.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { pixels, width, height } = atlasPreview;
    // Match gif::Frame::from_rgba_speed without changing the shared RGBA preview.
    let display = pixels;
    if (profile.target === "gif") {
      for (let i = 3; i < pixels.length; i += 4) {
        if (pixels[i] === 0 || pixels[i] === 255) continue;
        if (display === pixels) display = pixels.slice();
        display[i] = 255;
      }
    }
    ctx.putImageData(new ImageData(display, width, height), 0, 0);
  }, [atlasPreview, review, profile.target]);
  const dedupSlots = useMemo(() => {
    const counts = new Map<number, number>();
    for (const r of atlasPreview?.rects ?? []) counts.set(r.slot, (counts.get(r.slot) ?? 0) + 1);
    return counts;
  }, [atlasPreview?.rects]);
  const previewScaleStyle = !atlasPreview || previewZoom === "fit"
    ? undefined
    : { width: atlasPreview.width * Number(previewZoom), height: atlasPreview.height * Number(previewZoom) };
  const vramBytes = atlasPreview?.vramBytes ?? 0;
  const vramLabel = vramBytes >= 1024 * 1024
    ? `${(vramBytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(vramBytes / 1024).toFixed(1)} KB`;
  const previewTitle = tileTarget ? label("瓦片集预览", "Tileset preview")
    : mapTarget ? label("地图来源帧", "Map source frame")
    : tag ? label("Tag 帧预览", "Tag frame preview")
    : framePreview ? label("单帧预览", "Frame preview") : label("图集打包预览", "Atlas preview");
  // The preview scrubber shows one frame, while the output may cover the whole clip.
  const rangeText = tag ? label(`第 ${tag.from + 1}–${tag.to + 1} 帧`, `Frames ${tag.from + 1}–${tag.to + 1}`)
    : exportFrame !== undefined ? label(`第 ${exportFrame + 1} 帧`, `Frame ${exportFrame + 1}`)
    : p.layerSplit === "byTag" ? label("按 Tag 拆分", "Split by tag")
    : label(`全部 ${doc.frames.length} 帧`, `All ${doc.frames.length} frames`);
  const colorText = mapTarget ? label("主调色板", "Main palette")
    : !bake && !animationTarget && oneOff.paletteMode === "variants" ? label("全皮肤", "All skins")
    : !bake && !animationTarget && oneOff.paletteMode === "lut" ? "LUT"
    : doc.paletteVariants.length ? doc.paletteVariants.find(v => v.id === (bake ? previewVariantId : exportVariant))?.name
      ?? label("主调色板", "Main palette") : undefined;
  const framePng = (profile.target === "png-sheet" || profile.target === "png-sequence") && scope === "current";
  const plainFrame = framePng && p.layerSplit === "merged" && paletteMode === "diffuse" && !channels.length;
  // A sequence emits one PNG per matching tag, or one default PNG for an
  // untagged frame. Once reviewed, use the actual list including companions.
  const pngCount = framePng && review?.files.length
    ? review.files.filter(file => /\.png$/i.test(file.path)).length
    : !plainFrame ? 0 : profile.target === "png-sequence"
      ? Math.max(1, doc.tags.filter(t => t.from <= frame && frame <= t.to).length) : 1;
  const frameSize = output && `${doc.width * output.scale}×${doc.height * output.scale} px`;
  const summary = !previewError && !lightingIssue && output ? [
    rangeText, colorText, pngCount > 0 && label(`${pngCount} 张 PNG`, `${pngCount} PNG${pngCount === 1 ? "" : "s"}`),
    plainFrame && frameSize,
  ].filter(Boolean).join(" · ") : undefined;
  const showLayout = !framePreview && !tileTarget && !mapTarget;
  const splitField = (!animationTarget || p.layerSplit !== "merged") && <label className="export-split">
    {label("图层拆分", "Layer split")}
    <VisualSelect size={showLayout ? "xs" : "md"} ariaLabel={label("图层拆分", "Layer split")}
      value={p.layerSplit} disabled={bake || (mapTarget && p.layerSplit === "merged")} options={splitOptions}
      onChange={(layerSplit) => { setSourceIndex(0); packing({ layerSplit }); }} />
  </label>;

  const skinField = !bake && !mapTarget && doc.paletteVariants.length > 0 && oneOff.paletteMode === "diffuse" &&
    <label>{label("皮肤", "Skin")}<VisualSelect size="md" ariaLabel={label("皮肤", "Skin")} value={oneOff.variantId ?? ""}
      options={[
        { value: "", label: label("主调色板", "Main palette"), icon: <Palette size={14} /> },
        ...doc.paletteVariants.map(({ id, name }) => ({ value: id, label: name, icon: <Palette size={14} /> })),
      ]}
      onChange={(val) => { setStatus(undefined); setOneOff({ ...oneOff, variantId: val || undefined }); }} /></label>;

  return <Dialog title={currentPng ? label("导出当前帧 PNG", "Export current frame as PNG") : label("导出与引擎预设", "Export and engine profiles")}
    icon={currentPng ? FileImage : Download} close={close} className={currentPng ? "export-dialog export-current-png" : "export-dialog"}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (!review?.confirm) void execute(saveWithExport ? "save-export" : "export");
    }}>
      <div className="export-body">
      <div className="dialog-scroll" aria-busy={busy}>
        <fieldset className="export-fields" disabled={busy || choosing}>
          {!currentPng && <div className="two-fields">
            <label>{label("工程预设", "Project profile")}<VisualSelect size="md" ariaLabel={label("工程预设", "Project profile")}
              value={saved ? profile.id : ""} options={profileOptions} onChange={(nextId) => {
                setFollowChoice(undefined);
                loadProfile(projectProfile(nextId));
              }} /></label>
            <label>{label("预设名称", "Profile name")}<input value={profile.name} required maxLength={128} onChange={(e) => patch({ name: e.currentTarget.value })} /></label>
          </div>}
          <div className="two-fields">
            <label>{label("导出目标", "Export target")}<VisualSelect size="md" ariaLabel={label("导出目标", "Export target")}
              value={currentPng ? "current-png" : profile.target} options={targetOptions} onChange={changeTarget} /></label>
            <div className="export-base-field">
              <label>{currentPng ? label("文件名（不含 .png）", "Filename without .png") : label("文件名基础", "Base filename")}
                <input ref={baseField} value={followName ? "" : profile.baseName} placeholder={defaultBase} maxLength={120}
                  onChange={(e) => { setFollowChoice(false); patch({ baseName: e.currentTarget.value }); }} /></label>
              {!lighting && <ToggleSwitch label={label("跟随工程名", "Use project name")} checked={followName}
                onChange={next => {
                  setFollowChoice(next);
                  setStatus(undefined);
                  if (!next && !profile.baseName.trim()) patch({ baseName: defaultBase });
                }} />}
            </div>
          </div>
          <label>{label("输出目录", "Output folder")}<span className="inline-field"><input required value={profile.outputDir}
            placeholder={path ? label("输入绝对路径或相对工程目录", "Enter an absolute or project-relative path") : label("选择绝对目录", "Choose an absolute folder")}
            onChange={(e) => patch({ outputDir: e.currentTarget.value })} /><button className="secondary" type="button" data-initial-focus={currentPng && !path || undefined} onClick={() => void browse()}>
              <FolderOpen size={13} aria-hidden="true" /> {label("浏览", "Browse")}</button></span></label>
          {!path && profile.outputDir && !absolute && <p className="field-error">{label("请为未保存的工程选择绝对目录。", "Choose an absolute path for an unsaved project.")}</p>}
          {currentPng ? <>
            {skinField}
            <div className="export-png-size">
              <span>{label("输出尺寸", "Output size")} <output className="mono">{frameSize}</output></span>
              <SegmentedControl size="md" fullWidth ariaLabel={label("导出倍率", "Export scale")} value={String(p.scale)}
                options={[1, 4, 8].map(scale => {
                  const disabled = Math.max(doc.width, doc.height) * scale > MAX_ATLAS_SIDE;
                  return { value: String(scale), label: scale === 1 ? label("原尺寸", "Original") : scale + "×", disabled,
                    title: disabled ? label(`${scale}× 超出 ${MAX_ATLAS_SIDE} px 边长上限`,
                      `${scale}× exceeds the ${MAX_ATLAS_SIDE} px side limit`) : undefined };
                })}
                onChange={value => packing({ scale: Number(value) })} />
            </div>
          </> : <>
          <ExportLighting doc={rangeDoc} frame={exportFrame} tagId={tag?.id} layerSplit={p.layerSplit}
            view={lightingView} target={profile.target} settings={lighting}
            engine={outputEngine} onEngineChange={engineOptions => {
              if (!lighting) return patch({ engineOptions });
              setStatus(undefined);
              const { unityUrpLit, godotCanvasSpecular } = engineOptions;
              setTemporaryEngine({ unityUrpLit, godotCanvasSpecular });
            }}
            sync={!!storedProfile?.autoSyncOnSave && sameDestination && !review?.confirm?.warning} onChange={(next, focus) => {
              setPreviewMap(focus ?? "diffuse");
              setLighting(next); setStatus(undefined); setSourceIndex(0);
            }} />
          {lighting && profile.autoSyncOnSave && !storedProfile?.autoSyncOnSave && <p className="export-preview-note">
            {label("重置临时光照后可保存自动同步预设。", "Reset lighting to save a sync profile.")}
          </p>}
          {showLayout && <div className="export-packing">
            <div className="export-packing-head">
              <span className="pp-section-caption">{label("打包布局", "Packing layout")}</span>
              {splitField}
            </div>
            <div className="pp-layout-grid" role="group" aria-label={label("打包布局", "Packing layout")}>
              {layoutCards.map((card) => (
                <button key={card.value} type="button" className="pp-layout-card" aria-pressed={p.layout === card.value}
                  onClick={() => packing({ layout: card.value, columns: card.value === "grid" || validGridColumns(p.columns) ? p.columns : undefined })}>
                  <PackingLayoutGlyph layout={card.value} />
                  <span>{card.label}</span>
                </button>
              ))}
            </div>
          </div>}
          {!showLayout && !framePreview && splitField}
          {!review && source?.name !== undefined && <label>{label("预览分项", "Preview item")}
            {sources.length === 1 ? <span>{sourceOptions[0].label}</span> :
              <VisualSelect size="sm" ariaLabel={label("预览分项", "Preview item")}
                value={String(source === sources[sourceIndex] ? sourceIndex : 0)}
                options={sourceOptions} onChange={value => setSourceIndex(Number(value))} />}
          </label>}
          <div className={framePreview ? "two-fields" : "export-columns"}>
            {framePreview ? splitField : <label>{label("尺寸约束", "Size constraint")}
              <VisualSelect size="md" ariaLabel={label("尺寸约束", "Size constraint")}
                value={p.square ? "square" : p.pot ? "pot" : "free"}
                options={[
                  { value: "free", label: label("自由", "Free") },
                  { value: "pot", label: "2ⁿ" },
                  { value: "square", label: "1:1" },
                ]}
                onChange={val => packing({ pot: val === "pot", square: val === "square" })} />
            </label>}
            {!framePreview && <><NumberField label={label("间距", "Padding")} unit="px" value={p.padding} change={(padding) => packing({ padding })} min={0} max={8} />
            <NumberField label={label("边缘外扩", "Extrude")} unit="px" value={p.extrude} change={(extrude) => packing({ extrude })} min={0} max={2} /></>}
            <NumberField label={label("放大倍数", "Scale")} unit="×" value={p.scale} change={(scale) => packing({ scale })} min={1} max={8} />
          </div>
          {showColumns && <label>{label("网格列数", "Grid columns")}<input type="number" min={1} max={MAX_GRID_COLUMNS} step={1}
            placeholder={label("自动", "Auto")} value={Number.isFinite(p.columns) ? p.columns : ""}
            aria-invalid={issue === "columns"} aria-describedby={issue === "columns" ? "export-packing-error" : undefined}
            onChange={({ currentTarget: input }) => packing({
              columns: input.value === "" && !input.validity.badInput ? undefined : input.valueAsNumber,
            })} /></label>}
          {issue && <p className="field-error" id="export-packing-error" role="alert">{{
            columns: label(`网格列数须为 1–${MAX_GRID_COLUMNS} 的整数，留空可自动排布。`, `Enter a whole number from 1 to ${MAX_GRID_COLUMNS}, or leave blank for automatic layout.`),
            scale: label("放大倍数须为 1–8 的整数。", "Scale must be a whole number from 1 to 8."),
            padding: label("间距须为 0–8 的整数。", "Padding must be a whole number from 0 to 8."),
            extrude: label("边缘外扩须为 0–2 的整数。", "Extrusion must be a whole number from 0 to 2."),
          }[issue]}</p>}
          <div className="check-row">
            {showLayout && <><Check label={label("裁切透明边缘", "Trim transparent edges")} checked={p.trim} change={(trim) => packing({ trim })} />
            <Check label={label("重复帧去重", "Deduplicate frames")} checked={p.dedup} change={(dedup) => packing({ dedup })} /></>}
            {mapTarget && (profile.engineOptions.allowMapApproximation || doc.layers.some(layer =>
              (layer.kind === "group" && layer.opacity < 100) || layer.blendMode !== "normal" || layer.clippingMask)) &&
              <Check label={label("允许近似合成（可能改变组透明度、混合和剪贴效果）",
                "Allow approximate compositing (group opacity, blending and clipping may change)")}
                checked={!!profile.engineOptions.allowMapApproximation}
                change={(allow) => patch({ engineOptions: { ...profile.engineOptions, allowMapApproximation: allow || undefined } })} />}
            {mapTarget && (profile.engineOptions.omitMapEffects || doc.layers.some(layer =>
              (layer.kind === "group" || layer.kind === "tilemap") && layer.liveFx?.some(effect => effect.enabled))) &&
              <Check label={label("忽略瓦片层和组的实时特效，保留可编辑地图", "Omit tile and group effects to keep the map editable")}
                checked={!!profile.engineOptions.omitMapEffects}
                change={(omit) => patch({ engineOptions: { ...profile.engineOptions, omitMapEffects: omit || undefined } })} />}
            {(profile.target === "unity-2d" || profile.target === "godot-spriteframes") &&
              (profile.engineOptions.allowSingleCycle || (doc.metadata.animationPlays ?? 0) > 1 ||
                Object.values(doc.metadata.tagPlays ?? {}).some(count => count > 1)) &&
              <Check label={label("仅在有限循环展开超限时允许只播一轮",
                "Allow one cycle if a finite loop exceeds the limit")}
                checked={!!profile.engineOptions.allowSingleCycle}
                change={(allow) => patch({ engineOptions: { ...profile.engineOptions, allowSingleCycle: allow || undefined } })} />}
            {!lighting && <Check label={label("保存时自动同步", "Sync on save")} checked={profile.autoSyncOnSave} change={(autoSyncOnSave) => patch({ autoSyncOnSave })} />}
          </div>
          {profile.target === "unity-2d" && <NumberField label={label("Unity 每单位像素（PPU）", "Unity pixels per unit (PPU)")} value={profile.engineOptions.ppu ?? 16}
            change={(ppu) => patch({ engineOptions: { ...profile.engineOptions, ppu } })} min={0.01} max={1000000} step={0.01} />}
          {profile.target.startsWith("godot-") && <label>{label("Godot 资源目录", "Godot resource folder")}<input placeholder={profile.target === "godot-spriteframes"
            ? label("留空使用同目录资源", "Leave blank for the same folder")
            : "res://assets/sprites"}
            value={profile.engineOptions.resPrefix ?? ""} onChange={(e) => patch({ engineOptions: { ...profile.engineOptions,
              resPrefix: e.currentTarget.value || undefined } })} /></label>}
          {!mapTarget && <details className="export-options" key={animationTarget ? "animation" : "standard"} open={animationTarget}><summary>{label("单次导出选项", "One-off export options")}</summary><div className="two-fields">
            {playbackTag && <div className="export-range export-playback-range">
              <span>{label("帧范围", "Frame range")}</span>
              <button type="button" className="pp-chip-btn" aria-label={label("使用播放范围", "Use playback range")}
                aria-description={`${playbackTag.name} · ${playbackTag.from + 1}–${playbackTag.to + 1}`}
                disabled={tag === playbackTag} onClick={() => changeScope("tag", playbackTag.id)}>
                <Repeat2 aria-hidden />{label("使用播放范围", "Use playback range")}
                <span title={playbackTag.name}>{playbackTag.name}</span>
                <b>{playbackTag.from + 1}–{playbackTag.to + 1}</b>
              </button>
            </div>}
            {tileTarget && !tileTags ? <label>{label("来源帧", "Source frame")}<span>{label(`第 ${frame + 1} 帧`, `Frame ${frame + 1}`)}</span></label>
              : <label className={animationTarget ? "export-range" : undefined}>{!playbackTag && label("帧范围", "Frame range")}<SegmentedControl fullWidth size="sm" ariaLabel={label("帧范围", "Frame range")}
              value={scope}
              options={[
                { value: "all", label: tileTags ? label("每个 Tag", "Each tag") : label("全部帧", "All") },
                { value: "current", label: label("当前帧", "Current") },
                ...(canPickTag || tagScope ? [{ value: "tag" as const, label: label("指定 Tag", "By tag") }] : []),
              ]}
              onChange={changeScope} /></label>}
            {tagScope && <div className="export-range export-tag-range">
              <label>{label("动画 Tag", "Animation tag")}<VisualSelect size="md" ariaLabel={label("动画 Tag", "Animation tag")}
                value={tag?.id ?? ""} options={tagChoices.map(item => ({
                  value: item.id, label: item.name + " · " + (item.from + 1) + "–" + (item.to + 1),
                }))}
                onChange={(id) => changeScope("tag", id)} /></label>
              {tag && clip?.steps.length ? <div className="export-clip-info">
                <strong>{direction} · {tagPlays ? label(`播放 ${tagPlays} 次`, `${tagPlays} plays`) : tag.loop ? label("循环", "Loop") : label("单次", "Once")}</strong>
                <span>{label(`${clip.steps.length} 帧`, `${clip.steps.length} frames`)} · {gifMs !== undefined && gifMs !== clip.totalMs
                  ? label(`原始 ${clip.totalMs} ms · GIF ${gifMs} ms`, `Source ${clip.totalMs} ms · GIF ${gifMs} ms`)
                  : `${clip.totalMs} ms`}</span>
              </div> : <p className="field-error">{label("请重新选择动画 Tag。", "Choose an animation tag again.")}</p>}
            </div>}
            {!bake && !animationTarget && <label>{label("配色输出", "Palette output")}<SegmentedControl fullWidth size="sm" ariaLabel={label("配色输出", "Palette output")}
              value={oneOff.paletteMode ?? "diffuse"}
              options={[
                { value: "diffuse", label: label("单套", "Single") },
                { value: "variants", label: label("全皮肤", "Skins") },
                { value: "lut", label: "LUT" },
              ]}
              onChange={(paletteMode) => setOneOff({ ...oneOff, paletteMode })} /></label>}
            {skinField}
            {profile.target === "aseprite-json" && <label>{label("Aseprite 结构", "Aseprite format")}<SegmentedControl fullWidth size="sm"
              ariaLabel={label("Aseprite 结构", "Aseprite format")} value={oneOff.asepriteFormat ?? "hash"}
              options={[{ value: "hash", label: "Hash" }, { value: "array", label: "Array" }]}
              onChange={(asepriteFormat) => setOneOff({ ...oneOff, asepriteFormat })} /></label>}
          </div></details>}
          </>}
          {mapTarget && !doc.layers.some(({ kind }) => kind === "tilemap") &&
            <p className="field-error">{label("工程需要瓦片地图图层。", "This export needs a tilemap layer.")}</p>}
          {p.layerSplit === "bySlotItem" && (mapTarget || !doc.layers.some(({ groupMode }) => groupMode === "slot")) &&
            <p className="field-error">{mapTarget ? label("地图不支持按槽位部件拆分。请更换拆分方式。", "Maps cannot split by slot item. Choose another layer split.")
              : label("工程需要装备槽图层组。", "This export needs a slot group.")}</p>}
          {!lighting && <div className="export-profile-actions">
            {oneOffNotice && !review?.confirm?.warning && <p className="export-preview-note">{oneOffNotice}</p>}
            {saved && <button className="secondary" type="button" disabled={!!review?.confirm} onClick={() => { deleteProfile(profile.id); loadProfile(defaultProfile(path)); }}>{label("删除预设", "Delete profile")}</button>}
            <button className="secondary" type="button" disabled={!canRun || !!review?.confirm}
              onClick={() => void execute("save")}>{label("保存预设", "Save profile")}</button>
          </div>}
        </fieldset>
      </div>
      {!exportDoc ? <aside className="export-preview-pane" role={lightingError ? "alert" : "status"}>
          {lightingError ? <p className="field-error">{lightingError}</p>
            : <strong>{bake ? label("正在逐帧烘焙光照…", "Baking lighting for each frame…")
              : label("正在生成材质贴图…", "Preparing material maps…")}</strong>}
        </aside>
        : !atlasPreview ? null : review && review.confirm?.intent !== "save" ? <ExportOutputList review={review} busy={busy} back={() => setReview(undefined)} />
        : previewError ? <aside className="export-preview-pane" role="alert">
          <strong>{previewError === "empty" || previewError === "slot" ? label("请检查图层拆分", "Check the layer split") : label("请检查瓦片集", "Check the tileset")}</strong>
          <p className="field-error">{{
            grid: label("画布宽高须能被瓦片网格整除。", "The tile grid must divide the canvas evenly."),
            blob16: label("Blob16 需要 4×4 网格。", "Blob16 needs a 4×4 grid."),
            blob47: label("Blob47 需要 8×6 或 12×4 网格。", "Blob47 needs an 8×6 or 12×4 grid."),
            tsx: label("此尺寸约束会产生额外瓦片，请选择自由尺寸。", "This constraint adds extra tiles. Choose Free size."),
            empty: label("没有可拆分的图层。", "No layers available to split."),
            slot: label("请将装备槽移至顶层并取消剪贴，再按部件拆分。", "Move equipment slots to the top level and remove clipping before splitting by item."),
          }[previewError]}</p>
        </aside>
        : atlasPreview.overLimit ? <aside className="export-preview-pane" role="status">
          <strong>{showSheet ? label("图集超出限制", "Atlas limit exceeded") : label("超过实时预览尺寸", "Live preview size exceeded")}</strong>
          <p className="export-preview-note">{showSheet && !tileTarget && output?.layout === "packed" ? label(
            "打包尺寸超过 4096 × 4096 px。请减小倍数、间距或外扩，或更换布局。",
            "Atlas exceeds 4096 × 4096 px. Reduce scale, padding or extrusion, or change the layout.") : label(
            `预计 ${atlasPreview.width} × ${atlasPreview.height} px，超过预览上限 4096 × 4096 px。可缩小倍数、调整布局或选单帧，在「输出清单」核对尺寸。`,
            `Estimated ${atlasPreview.width} × ${atlasPreview.height} px exceeds the 4096 × 4096 px preview limit. Reduce scale, change layout or select one frame. Check sizes in Output files.`)}</p>
        </aside>
        : <aside className="export-preview-pane" aria-label={previewTitle}>
        <div className="export-preview-head">
          <strong>{currentPng ? label("预览缩放", "Preview zoom") : previewTitle}</strong>
          <div className="export-preview-tools">
            <SegmentedControl size="xs" ariaLabel={label("预览缩放", "Preview zoom")} value={previewZoom}
              options={[
                { value: "fit", label: label("适应", "Fit") },
                { value: "1", label: "1×" },
                { value: "2", label: "2×" },
              ]}
              onChange={setPreviewZoom} />
            {showSheet && !!atlasPreview.rects.length && <ToggleChip label={label("框线", "Boxes")} checked={showBounds} onChange={setShowBounds} />}
          </div>
        </div>
        {channels.length > 0 && <SegmentedControl<MaterialChannel | "diffuse"> size="sm" fullWidth
          ariaLabel={label("贴图预览", "Map preview")} value={previewChannel ?? "diffuse"} onChange={setPreviewMap}
          options={[
            { value: "diffuse", label: label("原图", "Base") },
            ...channels.map(value => ({ value, label: {
              normal: label("法线 _n", "Normal _n"), specular: label("高光 _s", "Specular _s"),
              emission: label("自发光 _e", "Emission _e"),
            }[value] })),
          ]} />}
        <div className={"export-preview-stage checker checker-slate" + (previewZoom === "fit" ? " is-fit" : "")}>
          <div className="export-preview-frame" style={previewScaleStyle ?? fitPreviewFrame(atlasPreview.width, atlasPreview.height)}>
            <canvas ref={atlasCanvasRef} className="export-preview-canvas" />
            {showBounds && showSheet && (
              <svg className="export-preview-boxes" viewBox={`0 0 ${atlasPreview.width} ${atlasPreview.height}`} preserveAspectRatio="none" aria-hidden="true">
                {atlasPreview.rects.filter((r) => r.duplicateOf === undefined).map((rect) => {
                  const shared = (dedupSlots.get(rect.slot) ?? 1) > 1;
                  return <g key={rect.slot}>
                    <rect
                      x={rect.x + 0.25}
                      y={rect.y + 0.25}
                      width={Math.max(0.5, rect.w - 0.5)}
                      height={Math.max(0.5, rect.h - 0.5)}
                      className={shared ? "atlas-box is-shared" : "atlas-box"}
                    />
                  </g>;
                })}
              </svg>
            )}
          </div>
        </div>
        {clip && clip.steps.length > 0 && <div className="export-frame-scrubber">
          <span className="mono">{step + 1} / {clip.steps.length}</span>
          <input type="range" min={1} max={clip.steps.length} step={1} value={step + 1} disabled={clip.steps.length === 1}
            aria-label={label("按导出顺序查看", "Review in export order")}
            onChange={event => setPreviewStep(event.currentTarget.valueAsNumber - 1)} />
          <span>{label("第 " + (previewFrame + 1) + " 帧", "Frame " + (previewFrame + 1))}</span>
        </div>}
        {!currentPng && <div className="export-preview-stats">
          <div>
            <span>{showSheet ? label("预计图集尺寸", "Est. atlas size") : label("单帧尺寸", "Frame size")}</span>
            <strong className="mono">{atlasPreview.width}×{atlasPreview.height} px</strong>
          </div>
          {atlasPreview.tiles ? <>
            <div><span>{label("来源帧", "Source frame")}</span>
              <strong className="mono">{label(`第 ${atlasPreview.tiles.frame + 1} 帧`, `Frame ${atlasPreview.tiles.frame + 1}`)}</strong></div>
            <div><span>{label("瓦片尺寸", "Tile size")}</span>
              <strong className="mono">{atlasPreview.tiles.w}×{atlasPreview.tiles.h} px</strong></div>
            <div><span>{label("网格 · 瓦片数", "Grid · Tiles")}</span>
              <strong className="mono">{atlasPreview.tiles.columns}×{atlasPreview.tiles.rows} · {atlasPreview.uniqueSlots}</strong></div>
          </> : showSheet ? <><div>
            <span>{label("空间利用率", "Occupancy")}</span>
            <strong className="mono">{atlasPreview.occupancyPct}%</strong>
          </div>
          <div>
            <span>{label("有效槽位", "Packed slots")}</span>
            <strong className="mono">
              {atlasPreview.uniqueSlots}/{atlasPreview.totalFrames}
              {atlasPreview.deduplicatedCount > 0 && ` (-${atlasPreview.deduplicatedCount})`}
            </strong>
          </div></> : !clip && <div><span>{label("来源帧", "Source frame")}</span>
            <strong className="mono">{label(`第 ${previewFrame + 1} 帧`, `Frame ${previewFrame + 1}`)}</strong></div>}
          {!mapTarget && <div>
            <span>{label("预计显存", "Est. VRAM")}</span>
            <strong className="mono">{vramLabel}</strong>
          </div>}
        </div>}
        {profile.target === "gif" && <p className="export-preview-note" role="status">{label(
          "GIF 会将半透明像素转为不透明。APNG 和 WebP 可保留半透明。",
          "GIF makes translucent pixels opaque. APNG and WebP preserve them.",
        )}</p>}
        {tileTags && scope === "all" && <p className="export-preview-note">{label(
          "各 Tag 取当前帧，超出范围时取该段首帧。",
          "Each tag uses the current frame if in range, otherwise its first.",
        )}</p>}
        {showBounds && atlasPreview.deduplicatedCount > 0 && (
          <p className="export-preview-note">
            {label("琥珀色虚线框标出重复帧共用的位置。", "Amber dashed boxes mark shared frames.")}
          </p>
        )}
      </aside>}
      </div>
      <ExportActions status={status} summary={summary} confirm={review?.confirm} saveWithExport={saveWithExport} nameCopy={nameCopy}
        working={working} disabled={!canRun || busy || choosing} close={close} execute={execute} />
    </form>
  </Dialog>;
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
      <label>{range}<select aria-label={range} value={scope} onChange={e => setScope(e.target.value)}>
        <option value="all">{label("全部帧", "All frames")} · {doc.frames.length}</option>
        <option value="selection" disabled={!selectionValid}>{label("时间轴所选帧", "Timeline selection")} · {picked.length}</option>
      </select></label>
      {!valid && <p role="alert">{label("帧范围已变化，请重新选择。", "The frame range changed. Select frames again.")}</p>}
      <label>{alignment}<select aria-label={alignment} value={alignmentMode} onChange={e => setMode(e.target.value as GroundAlignMode)}>
        <option value="bottom" disabled={single}>{label("对齐最低轮廓底边", "Align to lowest silhouette edge")}</option>
        <option value="pivotCenter">{label("底边中心对齐文档锚点", "Center bottom edge on document pivot")}</option>
        {overrides && <option value="framePivotCenter">{label("底边中心对齐各帧锚点", "Center bottom edge on each frame’s pivot")}</option>}
      </select></label>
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
  const [red, green, blue, alpha] = rgba(color);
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
  return colorHex([byte(red), byte(green), byte(blue), alpha]);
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

export function BrushDialog({ brushes, captured, cancel, save, pick, remove, undo, revision }: Buttons & {
  brushes: NonNullable<PixelDocument["customBrushes"]>; captured: boolean;
  save: (name: string) => number | undefined; pick: (id: string) => void; remove: (id: string) => number | undefined;
  undo: () => void; revision: number;
}) {
  const [name, setName] = useState(label("印章", "Stamp"));
  const [last, setLast] = useState<{ revision?: number; message: string }>();
  const full = brushes.length >= MAX_CUSTOM_BRUSHES;
  return <Dialog title={label("工程印章笔刷", "Project stamps")} close={cancel}>
    <form className="dialog-form" onSubmit={(event) => {
      event.preventDefault();
      if (captured && name.trim() && !full) setLast({ revision: save(name.trim()), message: label("已保存印章", "Stamp saved") });
    }}>
      {brushes.length > 0 && <ul className="brush-slots">{brushes.map((brush) => <li key={brush.id}>
        <button type="button" onClick={() => pick(brush.id)} data-tip={brush.name}>
          <span>{brush.name}</span><small>{brush.w}×{brush.h} px</small>
        </button>
        <button type="button" aria-label={label(`移除 ${brush.name}`, `Remove ${brush.name}`)}
          onClick={() => setLast({ revision: remove(brush.id), message: label("已移除印章", "Stamp removed") })}>{label("移除", "Remove")}</button>
      </li>)}</ul>}
      {!captured && !brushes.length && <small>{label("先框选像素，再选「编辑 → 捕获印章笔刷」。", "Select pixels, then choose Edit → Capture stamp.")}</small>}
      {last?.revision === revision && <div className="stamp-notice" role="status">
        {last.message}<button type="button" className="secondary" onClick={() => { undo(); setLast(undefined); }}>{label("撤销", "Undo")}</button>
      </div>}
      {full && <small>{label(`已达到 ${MAX_CUSTOM_BRUSHES} 个印章的上限。`, `Limit of ${MAX_CUSTOM_BRUSHES} stamps reached.`)}</small>}
      {captured && <label>{label("新印章名称", "New stamp name")}
        <input data-initial-focus value={name} maxLength={128} onChange={(event) => setName(event.currentTarget.value)} /></label>}
      <div className="dialog-footer">
        <button type="button" className="secondary" onClick={cancel}>{label("关闭", "Close")}</button>
        {captured && <button type="submit" className="primary" disabled={!name.trim() || full}>{label("保存到工程", "Save to project")}</button>}
      </div>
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
      {preview && <div className="dialog-art checker checker-slate">
        <Artwork width={w} height={h} pixels={preview.pixels} label={label("像素化预览", "Pixelation preview")} maxSide={150} />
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
